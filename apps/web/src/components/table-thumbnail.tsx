"use client";

import Link from "next/link";
import { ImageOff } from "lucide-react";

import { ProductHeroImage } from "@/components/product-hero-image";
import { getProductSketchPreviewSource, type SketchFilePreview } from "@/lib/product-hero";

type TableThumbnailProps = {
  entity: "project" | "product";
  number: string;
  title: string;
  href: string;
  file: SketchFilePreview | null | undefined;
};

export function TableThumbnail({ entity, number, title, href, file }: TableThumbnailProps) {
  const project = entity === "project";
  return (
    <Link
      href={href}
      aria-label={project ? `Открыть проект ${number}` : `Открыть изделие ${number}`}
      onClick={event => event.stopPropagation()}
      className="flex h-12 w-16 shrink-0 items-center justify-center overflow-hidden rounded-md bg-muted/50 ring-1 ring-border/60"
    >
      {file && getProductSketchPreviewSource(file) ? (
        <ProductHeroImage
          sketch={file}
          alt={project ? `Обложка проекта ${number} · ${title}` : title}
          className="h-full w-full object-contain p-0"
          errorDisplay="icon"
          errorLabel={project ? "Обложка не загрузилась" : "Эскиз не загрузился"}
        />
      ) : (
        <ImageOff className="size-4 text-muted-foreground" aria-label={project ? "Нет обложки" : "Нет эскиза"} />
      )}
    </Link>
  );
}
