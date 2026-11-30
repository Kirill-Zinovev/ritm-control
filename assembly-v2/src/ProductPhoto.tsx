import { useEffect, useState } from "react";
import { productPhotoCandidates } from "./catalog-client";
import "./product-photo.css";
export function ProductPhoto({
  importId,
  id,
  sku,
  sourceUrl,
  thumbnailUrl,
  className = "",
}: {
  importId: string;
  id: string | null;
  sku: string;
  sourceUrl?: string | null;
  thumbnailUrl?: string;
  className?: string;
}) {
  const [attempt, setAttempt] = useState(0);
  useEffect(() => setAttempt(0), [id, importId, sourceUrl, thumbnailUrl]);
  const candidates = productPhotoCandidates({ importId, id, sourceUrl, thumbnailUrl });
  return candidates[attempt] ? (
    <img
      className={`catalog-photo ${className}`}
      src={candidates[attempt]}
      alt={`Фото ${sku}`}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      width={64}
      height={64}
      onError={() => setAttempt(n => n + 1)}
    />
  ) : (
    <span className={`catalog-photo photo-placeholder ${className}`}>
      {candidates.length ? "Фото недоступно" : "Нет фото"}
    </span>
  );
}
