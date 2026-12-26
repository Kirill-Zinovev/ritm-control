import { useState } from "react";
import { ZoomIn } from "lucide-react";
import { productPhotoCandidates } from "./catalog-client";
import { ProductPhoto } from "./ProductPhoto";
import { Dialog } from "./ui";
import "./desk-product-header.css";

type DeskProductHeaderProps = {
  sku: string;
  name: string;
  details: string;
  importId: string;
  photoId: string | null;
  sourceUrl?: string | null;
};

export function DeskProductHeader({ sku, name, details, importId, photoId, sourceUrl }: DeskProductHeaderProps) {
  const [zoom, setZoom] = useState(false);
  const photo = { sku, importId, id: photoId, sourceUrl };
  const canZoom = productPhotoCandidates(photo).length > 0;
  return (
    <>
      <div className="desk-product desk-inspector-product">
        {canZoom ? <button type="button" className="desk-product-photo" aria-label={"Увеличить фото " + sku}
          title="Увеличить фото" onClick={() => setZoom(true)}>
          <ProductPhoto {...photo} />
          <span className="desk-photo-zoom-icon" aria-hidden="true"><ZoomIn size={17} /></span>
        </button> : <div className="desk-product-photo"><ProductPhoto {...photo} /></div>}
        <div className="desk-product-summary">
          <b>{sku}</b><span>{name}</span><small>{details}</small>
        </div>
      </div>
      {zoom && <Dialog title={sku} className="desk-photo-dialog" onClose={() => setZoom(false)}>
        <ProductPhoto {...photo} className="desk-preview-photo" />
        {name && <p className="desk-photo-caption">{name}</p>}
      </Dialog>}
    </>
  );
}
