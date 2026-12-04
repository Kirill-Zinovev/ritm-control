import { CloudError } from "./access.js";
import { changeManagerPin, loginWithPin, logoutWithPin, resolvePrincipal } from "./auth.js";
import { designPeople, isDesignPerson } from "./localLayoutWorkflow.js";

const roleFor = name => Object.keys(designPeople).find(role => isDesignPerson(name, role));

export async function layoutEmployeeAccess(request, bindings, action) {
  if (action === "employee-sign-in") {
    const response = await loginWithPin(request, bindings, undefined, { managerAllowed: roleFor });
    const { displayName, mustChangePin } = await response.json();
    return Response.json({ ok: true, role: roleFor(displayName), mustChangePin }, { headers: response.headers });
  }
  if (action === "employee-sign-out") return logoutWithPin(request, bindings);

  const principal = await resolvePrincipal(request, bindings);
  const role = principal?.role === "manager" ? roleFor(principal.displayName) : null;
  if (action === "employee-session")
    return Response.json({ ok: true, role: role || null, mustChangePin: Boolean(role && principal.mustChangePin) },
      { headers: { "cache-control": "no-store" } });

  if (action === "employee-change-pin" && role && principal.mustChangePin)
    return changeManagerPin(request, bindings.DB, principal);
  throw new CloudError("layout_employee_required", "Войдите под своей учётной записью для работы с макетами.", 403);
}
