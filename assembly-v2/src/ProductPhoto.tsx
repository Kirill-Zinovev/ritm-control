import { useEffect, useState } from "react";
import { productPhotoCandidates } from "./catalog-client";
import "./product-photo.css";
export function ProductPhoto({
  importId,
  id,
  sku,
  sourceUrl,
  thumbnailUrl,
  exactSource,
  className = "",
}: {
  importId: string;
  id: string | null;
  sku: string;
  sourceUrl?: string | null;
  thumbnailUrl?: string;
  exactSource?: boolean;
  className?: string;
}) {
  const [attempt, setAttempt] = useState(0);
  useEffect(() => setAttempt(0), [id, importId, sourceUrl, thumbnailUrl, exactSource]);
  const candidates = productPhotoCandidates({ importId, id, sourceUrl, thumbnailUrl, exactSource });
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
