import {
  PHI_CMS_AREA_BIT_BY_KEY,
  PHI_CMS_AREA_KEYS,
  PhiCmsVisibilityContext,
  isPhiCmsAreaKey,
  readPhiCmsAreaKeyByBit,
  type PhiCmsAreaKey,
} from "@phis/contracts/cms";

/**
 * The Areas a Site has, read from the registry in `@phis/contracts/cms` (`PHI_CMS_AREAS`).
 *
 * Nothing here is a copy: the keys, the bits and the rule who may enter an Area are the registry's, and
 * phis-ui reads the same table. A Site gaining an Area gains one row there. The local names stay so the
 * readers did not have to move.
 */
export const PHIS_CMS_AREA_KEYS = PHI_CMS_AREA_KEYS;

export type PhisCmsAreaKey = PhiCmsAreaKey;

export const PHIS_SPECIAL_AREA_KEYS = PHIS_CMS_AREA_KEYS.filter(
  (area): area is Exclude<PhisCmsAreaKey, "public"> => area !== "public",
);

/** Where a person may land: every Area of the registry (`resolvePhiUserArea`). */
export type PhiResolvedUserArea = PhiCmsAreaKey;

export const isPhisCmsAreaKey = isPhiCmsAreaKey;

/** The stored `area_id` of an Area; an unnamed Area is the Public one, which is what a missing key means. */
export function resolvePhisCmsAreaMask(area: string | null | undefined) {
  return isPhiCmsAreaKey(area ?? "public")
    ? PHI_CMS_AREA_BIT_BY_KEY[(area ?? "public") as PhiCmsAreaKey]
    : PhiCmsVisibilityContext.PublicArea;
}

/**
 * The Area a stored `area_id` names. Every `area_id` Core writes is one of the registry's bits; a value it
 * does not know reads as Public, the one Area that grants nothing, as it always has here.
 */
export function resolvePhisCmsAreaKey(areaMask: number): PhisCmsAreaKey {
  return readPhiCmsAreaKeyByBit(areaMask) ?? "public";
}
