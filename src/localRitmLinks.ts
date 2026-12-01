export const localAssemblyUrl = "https://zzz:8672/";
export const localPrintingUrl = "https://zzz:8673/";

export const localPrintingDepartmentUrls = {
  roll: new URL("roll", localPrintingUrl).href,
  box: new URL("box", localPrintingUrl).href,
  cutter: new URL("cutter", localPrintingUrl).href,
};
