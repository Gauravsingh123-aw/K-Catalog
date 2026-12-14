import { z } from 'zod';

// Add a product from photos. Bodies with files are multipart/form-data: files go under `photos` / `documents`
// (repeat the part), every other field is a text part, objects and arrays as JSON. The same schemas accept plain
// application/json when there are no files (a text-only draft turn).

const MAX_PHOTOS = 5;
const file = <T extends string>(types: readonly [T, ...T[]]) => z.object({ type: z.enum(types), data: z.instanceof(Uint8Array) });
const photo = file(['image/jpeg', 'image/png']);
const photos = z.array(photo).min(1).max(MAX_PHOTOS); // the first is the primary image
export type UploadedFile = { type: string; data: Uint8Array };

const text = z.string().trim().min(1).max(200);
// Goes into DigiCatalog URLs: no slashes, dots or query characters.
const dgId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);

// The flat DigiCatalog product: attribute name -> value. Which attributes exist depends on the template.
export const productAttributes = z.record(z.string(), z.unknown());
export type ProductAttributes = z.infer<typeof productAttributes>;
export const imageRef = z.object({ url: z.string().min(1), role: z.string().min(1) });

// 1. Read the product off the photos
export const extractBody = z.object({ photos });
export const extractResponse = z.object({
  name: z.string().nullable(),
  brand: z.string().nullable(),
  category: z.string().nullable(),
  subCategory: z.string().nullable(),
});

// 2, 8. Categories, form template, claim options
export const categoriesResponse = z.object({ categories: z.array(z.object({ id: z.string(), name: z.string() })) });
export const categoryParams = z.object({ categoryId: dgId });
export const templateQuery = z.object({ category: text, subCategory: text });
export const templateResponse = z.object({ template: z.record(z.string(), z.unknown()) });
export const claimCategoriesResponse = z.object({ claims: z.record(z.string(), z.array(z.string())) });

// 3. Brand
export const brandQuery = z.object({ name: text });
export const brandSchema = z.object({ id: z.string(), name: z.string() });
export const brandLookupResponse = z.object({ brand: brandSchema.nullable() }); // null: create it
export const createBrandBody = z.object({ name: text });

// 4. Products already in the catalogue that look the same; best 5
export const duplicatesQuery = z.object({ title: text, brand: text.optional(), subCategory: text.optional() });
export const duplicatesResponse = z.object({
  matches: z.array(
    z.object({
      productId: z.string(),
      mcrId: z.string().nullable(),
      title: z.string().nullable(),
      brand: z.string().nullable(),
      images: z.array(imageRef),
      attributes: productAttributes,
    }),
  ),
});

// 5. Start the product from its photos
export const createProductBody = z.object({ categoryId: dgId, photos });
export const createProductResponse = z.object({ runId: z.string() });

// 6. Poll every 2.5 s, up to about 60 s
export const runParams = z.object({ runId: dgId });
export const runResponse = z.object({
  state: z.enum(['processing', 'ready', 'failed']),
  productId: z.string().nullable(), // set when ready
});

// 10. Quality
const ratio = z.object({ passed: z.number(), total: z.number(), ratio: z.number() });
export const qualityBody = z.object({ product: productAttributes });
export const qualitySchema = z.object({
  score: z.number(), // 0 to 100
  completeness: ratio,
  correctness: ratio,
  compliance: ratio,
  hardBlock: z.boolean(),
  failed: z.array(z.object({ field: z.string().nullable(), component: z.string().nullable(), detail: z.string().nullable() })),
});
export type Quality = z.infer<typeof qualitySchema>;

// 7. Load
export const productParams = z.object({ productId: dgId });
export const productResponse = z.object({
  id: z.string(),
  held: z.boolean(), // true: DigiCatalog needs fixes before it accepts the product
  product: productAttributes, // edit and send back whole
  imageRefs: z.array(imageRef), // send back the ones to keep
  errors: z.array(z.object({ field: z.string().nullable(), code: z.string().nullable(), message: z.string().nullable() })),
  quality: qualitySchema.nullable(),
  fetchClaims: z.boolean(), // true: call /v1/catalog/ai/claims to fill the claims
});

// 9. AI help. Only suggestions: nothing is saved until the draft or submit call.
export const imageTagsBody = z.object({ photos });
export const imageTagsResponse = z.object({ tags: z.array(z.string()) });
export const claimsBody = z.object({ product: productAttributes, photos });
export const claimsResponse = z.object({ claims: z.array(z.object({ name: z.string(), category: z.string().nullable() })) });
export const improveTextBody = z.object({ field: z.enum(['title', 'description', 'bulletPoints']), product: productAttributes });
export const improveTextResponse = z.object({ value: z.union([z.string(), z.array(z.string())]) });
export const improveImageBody = z.object({ photos: z.array(photo).length(1), product: productAttributes });
export const improveImageResponse = z.object({ imageBase64: z.string(), mimeType: z.string() });

// 11. Save a draft or submit
const evidence = {
  documents: z.array(file(['image/jpeg', 'image/png', 'application/pdf'])).max(10).default([]),
  // `document` is the position of the evidence file in `documents`; leave it out when there is none.
  claims: z.array(z.object({ name: text, category: text, document: z.number().int().nonnegative().optional() })).max(20).default([]),
};
const documentsExist = (b: { claims: { document?: number }[]; documents: unknown[] }) => b.claims.every((c) => c.document === undefined || c.document < b.documents.length);
const noSuchDocument = { path: ['claims'], message: 'document is not a position in documents' };

const productSave = z.object({
  product: productAttributes, // the whole product, unchanged and null fields included
  imageRefs: z.array(imageRef), // stored photos to keep, primary first; [] drops them all, so it is required
  photos: z.array(photo).max(MAX_PHOTOS).default([]), // new photos; placed after imageRefs
  ...evidence,
});
export const submitProductBody = productSave.refine(documentsExist, noSuchDocument);
export const saveDraftBody = productSave.extend({ turn: z.coerce.number().int().min(0).max(2 ** 31 - 1) }).refine(documentsExist, noSuchDocument);
export const saveProductResponse = z.object({ runId: z.string().nullable() });
export type ProductSave = z.infer<typeof submitProductBody>;

// 12. Submit a product with its variants: item 0 is the main product, each variant carries the full product.
// `photos` of an item are positions in the shared `photos` files, so one photo can serve several items.
export const submitVariantsBody = z
  .object({
    items: z.array(z.object({ product: productAttributes, imageRefs: z.array(imageRef), photos: z.array(z.number().int().nonnegative()).max(MAX_PHOTOS).default([]) })).min(2).max(20),
    photos: z.array(photo).max(40).default([]),
    ...evidence,
  })
  .refine(documentsExist, noSuchDocument)
  .refine((b) => b.items.every((i) => i.photos.every((p) => p < b.photos.length)), { path: ['items'], message: 'photos is not a position in photos' });
export type VariantsSubmit = z.infer<typeof submitVariantsBody>;
