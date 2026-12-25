import { useState } from "react";
import { productPhotoCandidates } from "./catalog-client";
import "./product-photo.css";
export function ProductPhoto({
  importId,
  id,
  sku,
  sourceUrl,
  thumbnailUrl,
  exactSource,
  candidateUrls,
  onPhotoError,
  className = "",
}: {
  importId: string;
  id: string | null;
  sku: string;
  sourceUrl?: string | null;
  thumbnailUrl?: string;
  exactSource?: boolean;
  candidateUrls?: readonly string[];
  onPhotoError?: () => void;
  className?: string;
}) {
  const candidates = candidateUrls ?? productPhotoCandidates({ importId, id, sourceUrl, thumbnailUrl, exactSource });
  const scope = JSON.stringify([importId, id, sku, sourceUrl, exactSource, candidateUrls ? null : thumbnailUrl]);
  return <PhotoImage key={scope} candidates={candidates} sku={sku} className={className} onPhotoError={onPhotoError}/>;
}

function PhotoImage({ candidates, sku, className, onPhotoError }: {
  candidates: readonly string[];
  sku: string;
  className: string;
  onPhotoError?: () => void;
}) {
  const [failed, setFailed] = useState<string[]>([]);
  const candidate = candidates.find(url => !failed.includes(url));
  return candidate ? (
    <img
      key={candidate}
      className={`catalog-photo ${className}`}
      src={candidate}
      alt={`Фото ${sku}`}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      width={64}
      height={64}
      onError={() => {
        setFailed(previous => previous.includes(candidate) ? previous : [...previous, candidate]);
        onPhotoError?.();
      }}
    />
  ) : (
    <span className={`catalog-photo photo-placeholder ${className}`}>
      {candidates.length ? "Фото недоступно" : "Нет фото"}
    </span>
  );
}
