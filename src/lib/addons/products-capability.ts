import "server-only";

import type {
  PhisProduct,
  PhisProductDraft,
  PhisProductId,
  PhisProductListInput,
  PhisProductState,
  PhisProductsCapabilityV1,
} from "@phis/contracts/addon";
import {
  PHIS_PRODUCT_SEARCH_MAX,
  PHIS_PRODUCT_SEARCH_QUERY_MAX,
  PHIS_PRODUCT_SEARCH_WORDS_MAX,
  PhisProductText,
  type PhisProductSearchInput,
} from "@phis/contracts/products";

import { schedulePhisAddonEventDelivery, schedulePhisGroupRuleAnnouncement } from "./event-trigger.ts";
import { readPhisInstalledProviders } from "./group-rule-providers.ts";
import { listProductListenersOf } from "./commerce-listeners.ts";
import { getPhisAddonInstalledManifest } from "./installed.ts";
import { isPhisProductId, isPhisProductKey, normalizePhisProductDraft, phisProductSourceLocaleAtSite } from "./product-draft.ts";
import { PhisProductError } from "./product-error.ts";
import { PHIS_PRODUCT_ATTRIBUTES_MAX_BYTES } from "@/lib/constants/products";
import { getPool } from "@/lib/db";
import { PhiImageAssetVariantKey } from "@/lib/constants/media";
import { readSiteAvailableLocales } from "@/db/sites";
import { resolvePhiLocaleBase, resolvePhiLocaleCapability, resolveSiteLocale } from "@/lib/locale";
import { resolvePhiMediaDeliveryUrl, resolvePhiMediaVariantUrl } from "@/lib/media-response";
import { translateSiteTextsWithCache } from "@/lib/translations";
import { notePhiTranslationUse } from "@/db/translation-usage";
import {
  annotateProduct,
  type PhisProductMedia,
  PHIS_PRODUCT_TEXT_FIELDS,
  phisProductTextContext,
  type PhisProductTextField,
  type PhisStoredProduct,
  listProducts,
  listProductsToTranslate,
  readProduct,
  registerProduct,
  removeProduct,
  searchProducts,
  setProductState,
} from "@/db/products.mts";

/**
 * `products:v1` for one request (SERVER_ADDONS.md, products:v1).
 *
 * Reading is open to whoever requires the capability. A supplier writes its own products and nobody
 * else's: the calling Add-on is closed over, never passed in, so another supplier's product is simply
 * not found. Any Add-on writes its own attributes entry and no one else's. Releasing, locking and
 * withdrawing another's product are the operator's and are not here.
 *
 * An unverified hook -- a public read point, nobody signed in -- reads the catalogue and nothing else: only
 * `active` products, whatever `states` or `ids` ask for, without `pendingTerms`; a product that is not (or
 * no longer) active is not found. A catalogue is public; what is not yet or no longer in it is not.
 * Attributes are part of a product and so are public. Every write is refused to it.
 */


const LIST_LIMIT_DEFAULT = 50;
const LIST_LIMIT_MAX = 200;
/**
 * The most missing titles and summaries one search has translated. Where more are missing, the answer says
 * `limited`: it may lack products whose words are only in a translation not made yet. A caller shows what it
 * got, as one that may be incomplete, and a later search fills the next ones.
 */
const SEARCH_FILL_MAX = 200;
const STATES: readonly PhisProductState[] = ["draft", "active", "withdrawn", "locked"];
/**
 * The picture's and the icon's Site-relative addresses, as Core addresses its own Media (assets:v1
 * `contentPath`), read now: the delivery for `imagePath` and `iconPath`, the `icon` image variant (64 x 64,
 * fitted whole on a transparent ground) for `imageListPath` and `iconListPath`, which a list or a table
 * shows. Both carry the Asset's revision, so the address changes when the picture does.
 */
const deliveryPath = (media: PhisProductMedia | null) => (media ? resolvePhiMediaDeliveryUrl(media) : null);
const listPath = (media: PhisProductMedia | null) => (media ? resolvePhiMediaVariantUrl(media, PhiImageAssetVariantKey.Icon) : null);

/** A product as a read answers it: as stored, with the texts in the language read and which of them are translations. */
type PhisReadProduct = PhisStoredProduct & { readonly translated?: number };

function present(product: PhisReadProduct, siteSourceLocale: string, publicView?: false): PhisProduct;
function present(product: PhisReadProduct | null, siteSourceLocale: string, publicView?: boolean): PhisProduct | null;
function present(product: PhisReadProduct | null, siteSourceLocale: string, publicView = false): PhisProduct | null {
  if (!product) return null;
  const { imageMedia, iconMedia, galleryMedia, textMessages: _textMessages, rowId: _rowId, ...rest } = product;
  // What is not in the catalogue yet is not public: a product shown to everybody has no pending terms.
  if (publicView && product.state !== "active") return null;
  return {
    ...rest,
    // Always a language: the product's own, else the Site's, which is what null keeps.
    sourceLocale: product.sourceLocale ?? siteSourceLocale,
    translated: product.translated ?? 0,
    ...(publicView ? { pendingTerms: null } : {}),
    imagePath: deliveryPath(imageMedia),
    iconPath: deliveryPath(iconMedia),
    imageListPath: listPath(imageMedia),
    iconListPath: listPath(iconMedia),
    // The gallery's pictures were each accepted as the picture is -- ready, public, in reach -- so every path is a public one.
    gallery: galleryMedia.map((media) => ({ assetId: media.id, path: deliveryPath(media)!, listPath: listPath(media) })),
  };
}

/**
 * A product as a signed-in reader is answered it, the picture's and the icon's addresses read now: what
 * `products:v1` hands an Add-on, and what the operator's directory (`GET /api/site/products`) lists, list
 * paths included. `siteSourceLocale` is the Site's source language, what a product without one of its own
 * is written in.
 */
export function presentPhisProduct(product: PhisStoredProduct, siteSourceLocale: string): PhisProduct {
  return present(product, siteSourceLocale);
}

const MOVABLE_STATES = new Set<string>(["draft", "active", "withdrawn"]);

/**
 * What a provider is told of a product's word it is asked to translate: the field, in natural language.
 * The stored context names the product as well (`phisProductTextContext`), which is identity and no hint.
 */
const PROVIDER_CONTEXTS: Readonly<Record<"title" | "summary" | "link_label", string>> = {
  title: "product title",
  summary: "product summary",
  link_label: "product link label",
};

/** The fields a provider is asked for where nobody translated them: not the description, a Markdown document. */
const FILLED_FIELDS = ["title", "summary", "link_label"] as const;

const FIELD_BITS: Readonly<Record<PhisProductTextField, number>> = {
  title: PhisProductText.Title,
  summary: PhisProductText.Summary,
  description: PhisProductText.Description,
  link_label: PhisProductText.LinkLabel,
};

/** A field's words as the product holds them; the link's label is the button's, '' without one. */
const textOf = (product: PhisStoredProduct, field: PhisProductTextField) =>
  field === "link_label" ? product.link?.label ?? "" : product[field];

/** The product with the words of a read in place, the link's label inside its link. */
function withTexts(product: PhisStoredProduct, texts: Partial<Record<PhisProductTextField, string>>) {
  const { link_label: linkLabel, ...words } = texts;
  return {
    ...product,
    ...words,
    ...(linkLabel !== undefined && product.link ? { link: { ...product.link, label: linkLabel } } : {}),
  };
}

/**
 * Products as read in `locale`, each from its own language (`sourceLocale`, null for the Site's):
 *
 * - written in `locale`: as written;
 * - a translation a person (or an earlier fill) keeps on the field's message for `locale` wins -- read with
 *   the product (`textMessages`), as a content entry's are;
 * - a title or a summary nobody translated goes the TR route's own way (`/api/v1/tr`): written in the Site's
 *   language, `translateSiteTextsWithCache` takes the Site path on the field's message; written in another,
 *   the external path, under `[extern]product <n> <field>`, rendered into the Site's
 *   language once and every other language from that rendering. Each message keeps its product's context
 *   (`storedContexts`) and the provider is told the field; one call per field and language for every product
 *   of the read;
 * - a description nobody translated stays its source, a Markdown document never being handed to a provider
 *   whole: the renderer translates it unit by unit, through the same route, from the product's language.
 *
 * `translated` carries the `PhisProductText` bits of the fields that answer a translation. The messages read
 * are noted as used.
 */
async function translateProducts(
  products: readonly PhisStoredProduct[],
  input: { siteId: number; locale: string; siteSourceLocale: string; availableLocales: readonly string[] },
): Promise<PhisReadProduct[]> {
  const same = (left: string, right: string) => resolvePhiLocaleBase(left) === resolvePhiLocaleBase(right);
  const languageOf = (product: PhisStoredProduct) => product.sourceLocale ?? input.siteSourceLocale;
  const asked = products.filter((product) => !same(languageOf(product), input.locale));
  const used: number[] = [];
  /** By product and field: the text in `locale` where somebody or something gave one. */
  const answers = new Map<PhisStoredProduct, Partial<Record<PhisProductTextField, string>>>();
  const answer = (product: PhisStoredProduct, field: PhisProductTextField, text: string) => {
    answers.set(product, { ...answers.get(product), [field]: text });
  };
  /** By product: the bits of the fields a translation held on their message answers, whatever it says. */
  const held = new Map<PhisStoredProduct, number>();
  for (const product of asked) {
    for (const field of PHIS_PRODUCT_TEXT_FIELDS) {
      const message = product.textMessages[field];
      if (!message) continue;
      used.push(message.msgId);
      if (message.translation === null) continue;
      answer(product, field, message.translation);
      held.set(product, (held.get(product) ?? 0) | FIELD_BITS[field]);
    }
  }
  for (const field of FILLED_FIELDS) {
    const byLanguage = new Map<string, PhisStoredProduct[]>();
    for (const product of asked) {
      if (textOf(product, field).trim() === "" || answers.get(product)?.[field] !== undefined) continue;
      byLanguage.set(languageOf(product), [...(byLanguage.get(languageOf(product)) ?? []), product]);
    }
    for (const [sourceLocale, group] of byLanguage) {
      // In the Site's language the field's own message, recorded by register; one that is not there yet is read as written.
      const texts = await translateSiteTextsWithCache({
        siteId: input.siteId, locale: input.locale, sourceLocale, canonicalLocale: input.siteSourceLocale, availableLocales: input.availableLocales,
        msgs: group.map((product) => textOf(product, field)), ctx: PROVIDER_CONTEXTS[field],
        storedContexts: group.map((product) => phisProductTextContext(product.rowId, field)), format: "text", create: false,
      });
      group.forEach((product, index) => answer(product, field, texts[index]!));
    }
  }
  notePhiTranslationUse("site", used);
  return products.map((product) => {
    const texts = answers.get(product) ?? {};
    let translated = held.get(product) ?? 0;
    for (const field of FILLED_FIELDS) {
      // A filled text that came back as written is no translation: a provider failed, or the language had none.
      if (texts[field] !== undefined && texts[field] !== textOf(product, field)) translated |= FIELD_BITS[field];
    }
    return { ...withTexts(product, texts), translated };
  });
}

/** The enabled Add-ons that declare a handler for `product.changed`. */
export const listPhisProductListeners = (): string[] => listProductListenersOf(getPhisAddonInstalledManifest());

export function buildPhisAddonProductsCapability(input: {
  /** The calling Add-on: the supplier of what it registers and the author of what it annotates. */
  addonId: string;
  siteId: number;
  /** The Site's source language: what a product without one of its own is written in. */
  siteSourceLocale: string;
  /** True when nobody authenticated and no signature stood in for them -- an unverified hook. */
  unauthenticated?: boolean;
  /** The Site's locales where the caller has read them already; read once on first need otherwise. */
  availableLocales?: readonly string[];
}): PhisProductsCapabilityV1 {
  const { addonId, siteId } = input;
  let offeredLocales: Promise<readonly string[]> | undefined;
  const readOffered = () => offeredLocales ??= input.availableLocales ? Promise.resolve(input.availableLocales) : readSiteAvailableLocales(siteId);

  const requireBelievableCaller = (call: string) => {
    if (input.unauthenticated) {
      throw new PhisProductError(
        "forbidden",
        `${addonId} called products.${call} from an unverified hook; a hook that touches products declares how its caller can be believed.`,
      );
    }
  };

  const written = <T>(result: T): T => {
    // After the commit; the outbox rows are already written, this only spares them the next tick.
    schedulePhisAddonEventDelivery(siteId);
    return result;
  };

  const readId = (id: PhisProductId) => {
    if (!isPhisProductId(id)) throw new PhisProductError("invalid_input", "A product id looks like @scope/name:key.");
    return id;
  };

  const { siteSourceLocale } = input;

  /**
   * The language a read answers its words in, or null for the words as written: absent, null, or a
   * language no translation is kept in. Anything but a string or null is refused. Which product needs
   * translating in it is each product's own language's to say (`translateProducts`).
   */
  const readLocale = async (locale: unknown) => {
    if (locale === undefined || locale === null) return null;
    if (typeof locale !== "string") throw new PhisProductError("invalid_input", "locale is a locale key such as de, or null for the texts as written.");
    const capability = resolvePhiLocaleCapability(locale);
    if (!capability) return null;
    // Always one the Site offers: any other resolves as `resolveSiteLocale` does (`de-CH` to `de`, else the Site's default).
    const offered = await readOffered();
    return resolveSiteLocale({ requestedLocale: capability.locale, defaultLocale: offered[0] ?? capability.locale, availableLocales: offered }).locale;
  };

  const inLocale = async (products: PhisStoredProduct[], locale: string | null): Promise<PhisReadProduct[]> =>
    locale ? translateProducts(products, { siteId, locale, siteSourceLocale, availableLocales: await readOffered() }) : products;

  const readKey = (key: string) => {
    if (!isPhisProductKey(key)) throw new PhisProductError("invalid_input", "A product key matches ^[a-z][a-z0-9.-]*$ and has at most 96 characters.");
    return key;
  };

  return {
    async list(request: PhisProductListInput = {}) {
      const publicView = input.unauthenticated === true;
      const ids = request.ids;
      if (ids !== undefined && (!Array.isArray(ids) || ids.length > LIST_LIMIT_MAX || !ids.every(isPhisProductId))) {
        throw new PhisProductError("invalid_input", `ids is a list of at most ${LIST_LIMIT_MAX} product ids.`);
      }
      // Named products are asked for whatever state they are in, unless states says otherwise.
      const states = publicView ? ["active" as const]
        : request.states === undefined ? (ids === undefined ? ["active" as const] : [...STATES]) : request.states;
      if (!Array.isArray(states) || states.length === 0 || !states.every((state) => STATES.includes(state))) {
        throw new PhisProductError("invalid_input", "states is a non-empty list of draft, active, withdrawn or locked.");
      }
      const limit = request.limit ?? LIST_LIMIT_DEFAULT;
      if (!Number.isInteger(limit) || limit < 1 || limit > LIST_LIMIT_MAX) {
        throw new PhisProductError("invalid_input", `limit is a whole number from 1 to ${LIST_LIMIT_MAX}.`);
      }
      for (const name of ["supplier", "publisher", "type"] as const) {
        if (request[name] !== undefined && typeof request[name] !== "string") throw new PhisProductError("invalid_input", `${name} is a string.`);
      }
      if (request.released !== undefined && typeof request.released !== "boolean") throw new PhisProductError("invalid_input", "released is a boolean.");
      const read = await readLocale(request.locale);
      const page = await listProducts(getPool(), {
        siteId, states, limit, cursor: request.cursor ?? null, ids, locale: read,
        supplier: request.supplier, publisher: request.publisher, type: request.type, released: publicView ? undefined : request.released,
      });
      const products = await inLocale(page.products, read);
      return { products: products.map((product) => present(product, siteSourceLocale, publicView)!), nextCursor: page.nextCursor };
    },

    async search(request: PhisProductSearchInput) {
      if (typeof request?.query !== "string") throw new PhisProductError("invalid_input", "query is a string.");
      const query = request.query.trim();
      const words = query.split(/\s+/u);
      // Characters are code points, as a text column and the Shop count them, not UTF-16 units.
      if (query === "" || [...query].length > PHIS_PRODUCT_SEARCH_QUERY_MAX || words.length > PHIS_PRODUCT_SEARCH_WORDS_MAX) {
        throw new PhisProductError("invalid_input",
          `query is 1 to ${PHIS_PRODUCT_SEARCH_QUERY_MAX} characters of at most ${PHIS_PRODUCT_SEARCH_WORDS_MAX} words.`);
      }
      const { ids } = request;
      if (ids !== undefined && (!Array.isArray(ids) || ids.length > PHIS_PRODUCT_SEARCH_MAX || !ids.every(isPhisProductId))) {
        throw new PhisProductError("invalid_input", `ids is a list of at most ${PHIS_PRODUCT_SEARCH_MAX} product ids.`);
      }
      const limit = request.limit ?? PHIS_PRODUCT_SEARCH_MAX;
      if (!Number.isInteger(limit) || limit < 1 || limit > PHIS_PRODUCT_SEARCH_MAX) {
        throw new PhisProductError("invalid_input", `limit is a whole number from 1 to ${PHIS_PRODUCT_SEARCH_MAX}.`);
      }
      const locale = await readLocale(request.locale);
      if (ids !== undefined && ids.length === 0) return { ids: [], limited: false };
      const scope = { siteId, siteSourceLocale, ids: ids ?? null };
      const search = () => searchProducts(getPool(), { ...scope, locale, words, limit, maxTexts: SEARCH_FILL_MAX });
      let found = await search();
      // Words are translated when they are read, and a product nobody has read yet would not be found by them:
      // what is missing is translated, and searched again. What the fill had no room for is not searched.
      const cut = found.fillCut;
      if (locale && found.fill.length > 0) {
        await inLocale(await listProductsToTranslate(getPool(), { siteId, locale, rowIds: found.fill }), locale);
        found = await search();
      }
      return { ids: found.ids, limited: found.limited || cut };
    },

    async get({ id, locale }) {
      const publicView = input.unauthenticated === true;
      const read = await readLocale(locale);
      const product = await readProduct(getPool(), siteId, readId(id), read);
      // What a public read would not be answered is not translated for it either.
      if (!product || (publicView && product.state !== "active")) return null;
      return present((await inLocale([product], read))[0]!, siteSourceLocale, publicView);
    },

    async register(draft: PhisProductDraft) {
      requireBelievableCaller("register");
      const normalized = normalizePhisProductDraft(draft, `${addonId}:${draft?.key}` as PhisProductId);
      const result = await registerProduct(getPool(), {
        siteId, supplier: addonId, listeners: listPhisProductListeners(),
        // The Site's own language is kept as null, also where the supplier names it (writing a product back).
        draft: { ...normalized, sourceLocale: phisProductSourceLocaleAtSite(normalized.sourceLocale, siteSourceLocale) },
      });
      return written(present(result.product, siteSourceLocale));
    },

    async setState({ key, state }) {
      requireBelievableCaller("setState");
      if (!MOVABLE_STATES.has(state)) {
        throw new PhisProductError(
          (state as string) === "locked" ? "forbidden" : "invalid_input",
          "state is draft, active or withdrawn; locking is the operator's.",
        );
      }
      const moved = await setProductState(getPool(), {
        siteId, supplier: addonId, key: readKey(key), state, listeners: listPhisProductListeners(), providers: readPhisInstalledProviders,
      });
      // A product back to `active` gave the members of its group rules their entries: their events now.
      if (state === "active") schedulePhisGroupRuleAnnouncement(siteId);
      return written(present(moved, siteSourceLocale));
    },

    async remove({ key }) {
      requireBelievableCaller("remove");
      return removeProduct(getPool(), { siteId, supplier: addonId, key: readKey(key) });
    },

    async annotate({ id, data }) {
      requireBelievableCaller("annotate");
      readId(id);
      if (data !== null) {
        if (typeof data !== "object" || Array.isArray(data)) throw new PhisProductError("invalid_input", "data is an object, or null to take the attributes away.");
        let serialized: string | undefined;
        try { serialized = JSON.stringify(data); } catch { serialized = undefined; }
        if (serialized === undefined) throw new PhisProductError("invalid_input", "data has to be JSON.");
        if (Buffer.byteLength(serialized) > PHIS_PRODUCT_ATTRIBUTES_MAX_BYTES) {
          throw new PhisProductError("invalid_input", `The attributes of one Add-on take at most ${PHIS_PRODUCT_ATTRIBUTES_MAX_BYTES} bytes as JSON.`);
        }
      }
      return written(present(await annotateProduct(getPool(), {
        siteId, productId: id, addonId, data: data as Record<string, unknown> | null, listeners: listPhisProductListeners(),
      }), siteSourceLocale));
    },
  } satisfies PhisProductsCapabilityV1;
}
