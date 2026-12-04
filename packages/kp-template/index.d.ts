export * from './transport';
export const assetRoot: string;
export const KP_RENDER_LIMITS: Readonly<{ requestBytes: number; docxRequestBytes: number; stateBytes: number; items: number;
  assetBytes: number; totalAssetBytes: number; pdfBytes: number; docxSources: number; docxPngBytes: number;
  docxTotalPngBytes: number; docxBytes: number; rasterPageBytes: number; deadlineMs: number; contractIdleMs: number; workerStopMs: number; queue: number }>;
export const sourceManifest: { files: Record<string, { sha256: string; bytes: number }> };
export const fontManifest: { cssSha256: string; files: { path: string; sha256: string; bytes: number }[] };
export function assetPath(name: string): string;
export function browserAsset(name: string): Buffer;
export function fontCss(mode?: 'data' | 'browser'): string;
export function offlinePrintHTML(state: unknown): string;
export function getKpTemplateIdentity(): { version: string; templateHash: string; sourceManifestHash: string; fontManifestHash: string; chromium: '141.0.0'; puppeteer: '24.43.1' };
export const SheetRender: {
  LOGO: string; sheetHTML(state: unknown): string; buildFullHTML(state: unknown): string;
  normalizeState(state: unknown): unknown; pdfFileName(state: unknown): string;
  paginateSpecifications(sheet?: Element): number;
  totalsOf(state: unknown): { total: number; sub: number; discount: number };
};
export const ContractModel: {
  normalizeSettings(value: unknown, state: unknown, documentId: string): unknown;
  defaults(...args: unknown[]): unknown; splitPayments(...args: unknown[]): unknown;
  summarize(...args: unknown[]): unknown; validate(...args: unknown[]): unknown;
  termsFor(...args: unknown[]): unknown; subjectFor(...args: unknown[]): unknown;
  currency(...args: unknown[]): unknown; minor(...args: unknown[]): unknown;
  money(...args: unknown[]): unknown; moneyWords(...args: unknown[]): unknown;
  integerWords(...args: unknown[]): unknown; plural(...args: unknown[]): unknown;
  isoDate(...args: unknown[]): unknown; validDate(...args: unknown[]): unknown; clone(...args: unknown[]): unknown;
};
export const contractTemplateVersion: number;
export function contractFileName(number: string): string;
export function generateDocx(settings: unknown, summary: unknown, profile: unknown, rendered: unknown): Promise<Buffer>;

export type FurnitureSectionGroup = 'construction' | 'hardware' | 'lighting' | 'filling';
export type FurnitureSectionType = 'body' | 'facade' | 'worktop' | 'upholstery' | 'insertsAndHandles' |
  'hardware' | 'lighting' | 'interiorFilling' | 'softFilling' | 'custom';
export type FurnitureSection = { id: string; type: FurnitureSectionType; group: FurnitureSectionGroup; label: string; value: string };
export type FurnitureSourceField = 'description' | 'size' | 'note';
export type TechnicalSpecifications = Record<FurnitureSourceField, string | null> & { sections: FurnitureSection[]; sourceGeneration: number; editRevision?: number };
export const FurnitureSpecifications: {
  GROUPS: readonly Readonly<{ id: FurnitureSectionGroup; label: string }>[];
  CATALOG: readonly Readonly<{ type: Exclude<FurnitureSectionType, 'custom'>; group: FurnitureSectionGroup; label: string }>[];
  SOURCE_FIELDS: readonly FurnitureSourceField[];
  empty(): TechnicalSpecifications;
  orderedSections(sections: readonly FurnitureSection[]): FurnitureSection[];
  fromLegacy(input: unknown): TechnicalSpecifications;
  forProduct(input: unknown): TechnicalSpecifications;
  fromProposalForProduct(input: unknown): TechnicalSpecifications;
  normalize(input: unknown): TechnicalSpecifications | null;
  normalizeProduct(input: unknown): TechnicalSpecifications | null;
  normalizeSection(input: unknown): FurnitureSection | null;
};
