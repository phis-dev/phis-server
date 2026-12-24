import "server-only";
import type { PhisLevelRequirement } from "@phis/contracts/levels";

import { createHash, randomUUID } from "node:crypto";

import {
  PHIS_ASSET_PUT_MAX_BYTES,
  type PhisAddonAssetSlotDescriptor,
  PhisAddonAssetView,
  PhisAddonSchemaDescriptor,
  PhisAssetsCapabilityV1,
  PhisRowIntent,
} from "./contract.ts";
import { inspectPhiMediaObject } from "@/lib/media-content-check";
import { commitMediaSpaceBytes } from "@/db/site-module-media";
import {
  PhiMediaDeliveryPolicy,
  PhisMediaSpaceKind,
  ensureAddonMediaSpace,
  ensureSiteMediaConfig,
  getMediaStorageProfile,
  isMediaStorageProfileWritable,
  releaseMediaSpaceReservation,
  isSiteMediaFullFor,
  readSiteMediaRoomFor,
  reserveMediaSpaceQuota,
  resolveEffectiveMediaQuotaBytes,
} from "@/db/media-spaces";
import { resolvePhiMediaDeliveryUrl } from "@/lib/media-response";
import {
  abortMediaUploadSessionByToken,
  claimMediaUploadSessionForFinalize,
  commitMediaUploadSessionWithDb,
  createMediaAsset,
  createMediaUploadSession,
  getMediaAssetBySiteAndChecksum,
  getMediaAssetBySiteAndId,
  getMediaUploadSessionByToken,
  releaseMediaUploadSessionFinalizeClaim,
} from "@/db/media";
import {
  PhiMediaUploadPurpose,
  PhiMediaUploadSessionStatus,
  createPhiMediaUploadSessionToken,
  isPhiMediaUploadBodyProxied,
  resolvePhiMediaUploadPlanKind,
  resolvePhiMediaUploadSessionKind,
} from "@/lib/media-upload-sessions";
import { deleteStoredPhiMediaAsset } from "@/lib/media-asset-delete";
import { createPhisMediaStorageServiceForProfile } from "@/lib/media-storage";
import { PHI_MEDIA_UPLOAD_SESSION_TTL_MS } from "@/lib/media-storage-policies-core";
import { phiMediaStorageProfileChecksumAlgorithm } from "@/lib/media-storage-profile-probe";
import { sniffPhiMediaContentType } from "@/lib/media-content-sniffer";
import { derivePhisAddonSchemaName } from "./schema-name.ts";
import { createPhisSignedDownload, readPhisSignedDownloadOptions } from "./signed-download.ts";
import {
  linkPhisAddonAsset,
  lockAndFindPhisAddonSpaceAssetByDigest,
  writePhisAddonAssetMirror,
  readPhisAddonAsset,
  readPhisAddonAssets,
  unlinkPhisAddonAsset,
  type PhisAddonAssetRow,
} from "@/db/server-addon-assets.mts";
import { getPool, withTransaction } from "@/lib/db";

/**
 * Filling the slots a table declared.
 *
 * Nothing here is a second upload lifecycle. Core reserves, receives, measures and hashes without
 * knowing who asked; this capability states the purpose at the start and reads it back at the end,
 * where the finished object becomes a row in the Add-on's table. What an Add-on says is which row and
 * which slot; where the object goes, what it is called and whether it arrived are Core's answers.
 *
 * The files live in the Add-on's own Media Space, so the Space's quota **is** the Add-on's quota. One
 * account over one set of bytes, rather than two that drift apart -- and the delivery Media already has
 * serves them, because they are Media Assets like any other.
 */

/*
 * How long a client has to deliver a body: the same figure the Media upload routes use, read from where the
 * storage lifecycle rules are derived from it. Two copies of this number would mean a storage cleaning up
 * after sessions that are still running, or long after they are gone.
 */
const RESERVATION_TTL_MS = PHI_MEDIA_UPLOAD_SESSION_TTL_MS;

/** Enough to recognise a container. The Media finalize reads the same amount for the same reason. */
const SNIFF_BYTES = 4096;

const DELIVERY_POLICIES = {
  public: PhiMediaDeliveryPolicy.Public,
  authenticated: PhiMediaDeliveryPolicy.Authenticated,
  internal: PhiMediaDeliveryPolicy.Internal,
} as const;

export class PhisAddonAssetError extends Error {}

function view(row: PhisAddonAssetRow): PhisAddonAssetView {
  // No object key. A key an Add-on holds is a key it could pass to `storage:v1`, and the two spaces are
  // meant to stay apart -- what it gets instead is Core's own address for the file.
  return {
    id: row.id,
    slot: row.slot,
    ownerId: row.ownerId,
    mediaAssetId: row.mediaAssetId,
    // Built here rather than described in the contract: the route and its cache revision are Core's,
    // and a path composed without the revision is one that revalidates forever and looks fine doing it.
    contentPath: resolvePhiMediaDeliveryUrl({
      id: row.mediaAssetId,
      deliveryRevision: row.deliveryRevision,
    }),
    byteSize: row.byteSize,
    contentType: row.contentType,
    checksum: row.checksumAlgorithm && row.checksumValue
      ? { algorithm: row.checksumAlgorithm, value: row.checksumValue }
      : null,
    createdAt: row.createdAt,
  };
}

/** Why a reservation was refused, as an Add-on is told. */
function noRoomMessage(reservation: "space-full" | "site-full") {
  return reservation === "site-full"
    ? "The site's media storage is full."
    : "This Add-on's store on this Site has no room for a file of that size.";
}

/**
 * `usage().availableBytes`: the room for one more file, the smaller of what the Space's ceiling and the
 * operator's limit on the Site leave, never negative; `null` where neither is set.
 */
function availableMediaBytes(input: { quotaBytes: number | null; heldBytes: number; siteRoomBytes: number | null }) {
  const spaceRoom = input.quotaBytes === null ? null : Math.max(0, input.quotaBytes - input.heldBytes);
  if (spaceRoom === null) return input.siteRoomBytes;
  return input.siteRoomBytes === null ? spaceRoom : Math.min(spaceRoom, input.siteRoomBytes);
}

export function buildPhisAddonAssetsCapability(input: {
  addonId: string;
  siteId: number;
  siteKey: string;
  actorUserId: number | null;
  schema: PhisAddonSchemaDescriptor | null;
  /** The same row authority the data capability writes under: attaching a file changes the row. */
  mayActOnRow: (input: { table: string; id: unknown; intent: PhisRowIntent }) => Promise<boolean>;
  /** Whether the actor meets a requirement on the Add-on's ladder: a slot's `requires` asks it. */
  meets: (requirement: PhisLevelRequirement) => Promise<boolean>;
  /** Where Core receives a body for a Provider that cannot take one directly. */
  proxyUploadUrl: (input: { token: string }) => string;
  /** Whether the Add-on declares a handler for `asset.changed`: only then is it told of a change to its slots. */
  announcesChanges: boolean;
  /** An unverified hook: it gets no signed address, since one hands a file to whoever holds it. */
  unauthenticated?: boolean;
}): PhisAssetsCapabilityV1 {
  const { addonId, siteId, siteKey, schema } = input;
  const schemaName = derivePhisAddonSchemaName(addonId);

  function requireTable(table: string) {
    const declared = schema?.tables.find((entry) => entry.name === table);
    if (!declared || (declared.assets ?? []).length === 0) {
      throw new PhisAddonAssetError(`"${table}" declares no asset slots.`);
    }
    return { schemaName, table };
  }

  /** The column `owner_id` points at: the asset table's foreign key names it, so the mirror must too. */
  function ownerKeyColumn(table: string) {
    return schema!.tables.find((entry) => entry.name === table)!.primaryKey[0]!;
  }

  function requireSlot(table: string, slot: string): PhisAddonAssetSlotDescriptor {
    const declared = schema?.tables.find((entry) => entry.name === table);
    const found = (declared?.assets ?? []).find((entry) => entry.name === slot);
    if (!found) {
      throw new PhisAddonAssetError(`"${table}" declares no asset slot named "${slot}".`);
    }
    return found;
  }

  /**
   * The row's authority, not the slot's -- and asked in every direction, not only where a file arrives.
   *
   * A file is part of the row it hangs off. Putting one there changes the row, taking one away changes
   * it too, and asking what a row carries is reading the row. Checking only the arriving file would
   * leave the other two as a quieter way past the same ladder, which is the thing this check exists to
   * prevent. The slot's `delivery` cannot stand in for it either: a file whose id, name and size are
   * readable by anyone has already given up most of what `internal` was keeping.
   */
  async function requireRowAuthority(table: string, ownerId: unknown, intent: PhisRowIntent) {
    if (!await input.mayActOnRow({ table, id: ownerId, intent })) {
      throw new PhisAddonAssetError(
        `Row ${String(ownerId)} of "${table}" is not this caller's to ` +
        `${intent === "read" ? "read" : "change"}.`,
      );
    }
  }

  /**
   * Who may act on these slots of this row: the slots' `requires` first, then the row.
   *
   * The requirements are asked before the row for the reason a declared query asks them first: whether this
   * caller may touch the slot at all does not depend on which row they named, and a refusal answered
   * first cannot tell them the row exists. Refused loudly, unlike the ladder -- a missing level is not
   * "no row for you".
   *
   * On a table with neither owner nor group the row has no authority to give, and validation has made
   * every slot there state `requires`. That is then the whole of it, as it is for such a table's writes.
   *
   * Reading a `public` slot asks no level. Its files are fetched by anyone who has the address, so saying
   * which files the row carries gives away nothing the delivery has not -- and a catalogue that shows a
   * product's pictures to a visitor must be able to ask. The row's own authority still applies where
   * there is one, and a slot that is not public keeps its `requires` for reading too.
   */
  async function requireSlotAuthority(
    table: string,
    slots: readonly PhisAddonAssetSlotDescriptor[],
    ownerId: unknown,
    intent: PhisRowIntent,
  ) {
    for (const slot of slots) {
      const openRead = intent === "read" && (slot.delivery ?? "public") === "public";
      if (slot.requires && !openRead && !await input.meets(slot.requires)) {
        throw new PhisAddonAssetError(
          `Slot "${slot.name}" of "${table}" requires a level or duty this actor does not hold.`,
        );
      }
    }
    const declared = schema!.tables.find((entry) => entry.name === table)!;
    if (declared.ownerScoped === true || declared.groupScoped === true) {
      await requireRowAuthority(table, ownerId, intent);
      return;
    }
    if (slots.some((slot) => !slot.requires)) {
      // Validation refuses such a manifest; reaching this is a descriptor that bypassed it.
      throw new PhisAddonAssetError(`"${table}" judges no row, and a slot on it states no requires.`);
    }
  }

  async function resolveSpace() {
    const space = await ensureAddonMediaSpace(siteId, addonId);
    const profile = await getMediaStorageProfile(siteId, space.defaultStorageProfileId);
    if (!profile) {
      throw new PhisAddonAssetError("This Site has no default Storage Profile.");
    }
    // Only reservations come through here, and a disabled Profile takes no new objects.
    if (!isMediaStorageProfileWritable(profile)) {
      throw new PhisAddonAssetError("This Site's Storage Profile is disabled and takes no new uploads.");
    }
    return {
      space,
      profile,
      service: await createPhisMediaStorageServiceForProfile(profile, siteKey),
    };
  }

  /**
   * The store a session's bytes went to, which is the one named when it was reserved.
   *
   * Not the Space's default of today: a Profile switched between `begin` and `finalize` would otherwise
   * have the object looked for, recorded and abandoned in a store it was never written to.
   */
  async function resolveSessionStore(session: { spaceId: number; storageProfileId: number }) {
    const space = await ensureAddonMediaSpace(siteId, addonId);
    if (session.spaceId !== space.id) {
      throw new PhisAddonAssetError("The reservation does not belong to this Add-on's Space.");
    }
    const profile = await getMediaStorageProfile(siteId, session.storageProfileId);
    if (!profile) {
      throw new PhisAddonAssetError("The Storage Profile this reservation was made in is unavailable.");
    }
    return {
      space,
      profile,
      service: await createPhisMediaStorageServiceForProfile(profile, siteKey),
    };
  }

  /**
   * Gives a file up entirely: the object, the variants derived from it, the row and the Space's figures.
   *
   * Best effort by construction. Both callers have already removed what pointed at the file, and the
   * link is the part that had to succeed -- a file nobody points at is findable and can be swept, where
   * a row pointing at nothing is neither.
   *
   * The Space is checked rather than assumed. The id comes out of this Add-on's own link table, so a
   * file from anywhere else would be a fault in Core; but the argument reaches a delete either way, and
   * a delete that ranges further than the caller can address is not one to leave standing on an
   * argument about who could have written the id.
   */
  async function release(spaceId: number, mediaAssetId: number) {
    const asset = await getMediaAssetBySiteAndId(siteId, mediaAssetId);
    if (!asset || asset.spaceId !== spaceId) {
      return;
    }
    await deleteStoredPhiMediaAsset(asset, siteKey).catch(() => {});
  }

  /**
   * Reads the session and proves it is this Add-on's, on this Site, in this slot, and this caller's.
   *
   * The actor is checked here for the reason the delivery route checks it there: a reservation names
   * who it was made for, and only they may redeem it. Without it the row authority `begin` established
   * would hold for one call and be spendable by whoever else came to hold the token.
   */
  async function requireSession(token: string, table: string) {
    const session = await getMediaUploadSessionByToken(token);
    const ref = session?.purposeRef as
      { addonId?: string; table?: string; ownerId?: string; slot?: string } | null | undefined;
    if (
      !session
      || session.siteId !== siteId
      || session.purpose !== PhiMediaUploadPurpose.AddonAsset
      || ref?.addonId !== addonId
      || ref?.table !== table
      || session.actorUserId !== input.actorUserId
    ) {
      // One answer for "no such reservation" and "not yours", because the two together are what a
      // caller would otherwise use this to tell apart.
      throw new PhisAddonAssetError(`Reservation ${token} is not open.`);
    }
    return { session, ref: ref as { ownerId: string; slot: string } };
  }

  return Object.freeze({
    async begin({ table, ownerId, slot, contentType, sizeBytes, sha256, filename }) {
      requireTable(table);
      const declared = requireSlot(table, slot);

      if (!Number.isInteger(sizeBytes) || sizeBytes <= 0) {
        throw new PhisAddonAssetError("A reservation must state a whole number of bytes above zero.");
      }
      if (sizeBytes > declared.maxBytes) {
        throw new PhisAddonAssetError(
          `Slot "${slot}" takes at most ${declared.maxBytes} bytes; this is ${sizeBytes}.`,
        );
      }
      const maxObjectBytes = (await ensureSiteMediaConfig(siteId)).maxObjectBytes;
      if (sizeBytes > maxObjectBytes) {
        throw new PhisAddonAssetError(
          `Object is ${sizeBytes} bytes; this Site allows ${maxObjectBytes}.`,
        );
      }
      if (!declared.contentTypes.includes(contentType)) {
        throw new PhisAddonAssetError(
          `Slot "${slot}" takes ${declared.contentTypes.join(", ")}; this is "${contentType}".`,
        );
      }
      if (sha256 !== undefined && !/^[0-9a-f]{64}$/.test(sha256)) {
        throw new PhisAddonAssetError("A stated digest must be 64 lowercase hex characters.");
      }
      if (input.actorUserId == null) {
        // Every upload is somebody's. A file with no actor behind it has nobody to answer for it, and
        // the Space's own records are built around there being one.
        throw new PhisAddonAssetError("An upload needs an authenticated actor.");
      }
      // Putting a file on a row changes it, so whoever may change it may put one there.
      await requireSlotAuthority(table, [declared], ownerId, "update");

      const { space, profile, service } = await resolveSpace();
      /*
       * Reserving IS the check, in one conditional statement.
       *
       * Read the total, find room, then write, and two uploads arriving together both read the same
       * figure and both proceed. And it happens now rather than at the end because the ceiling exists to
       * bound what the store holds: deciding at the end would let ten clients write a gigabyte apiece
       * and then refuse the bookkeeping for five of them, with the bytes already paid for.
       */
      const reservation = await reserveMediaSpaceQuota({ spaceId: space.id, bytes: sizeBytes });
      if (reservation !== "reserved") {
        throw new PhisAddonAssetError(noRoomMessage(reservation));
      }

      const token = createPhiMediaUploadSessionToken();
      const originalName = filename?.trim() || `${slot}-${randomUUID()}`;
      const storageKey = service.createUploadTempStorageKey({ siteKey, token, originalName });
      const expiresAt = new Date(Date.now() + RESERVATION_TTL_MS).toISOString();

      try {
        /*
         * The plan is the Provider's answer, and the digest is what decides which one it may give.
         *
         * Where the endpoint verifies a digest the client states, the bytes may go straight to it: a
         * wrong one is refused there and never becomes an object, so Core can take the client's figure
         * as true without ever having seen a byte. Where it does not, the body comes through Core,
         * which hashes it in flight. Either way the digest is established rather than asserted.
         *
         * Which algorithm was settled for this Profile when it was probed. The Add-on states a SHA-256,
         * so a Profile that verifies something else cannot use the client's figure at all -- the body
         * takes the proxied path and Core hashes it, which is the same answer under the same name.
         */
        const algorithm = await phiMediaStorageProfileChecksumAlgorithm(profile, siteKey);
        const verifies = algorithm === "sha256";
        const plan = await service.createUploadPlan({
          token,
          storageKey,
          contentType,
          sizeBytes,
          expiresAt,
          proxyUploadUrl: input.proxyUploadUrl({ token }),
          ...(verifies && sha256 ? { checksum: { algorithm: "sha256" as const, value: sha256 } } : {}),
        });

        await createMediaUploadSession({
          token,
          siteId,
          actorUserId: input.actorUserId,
          spaceId: space.id,
          storageProfileId: profile.id,
          status: PhiMediaUploadSessionStatus.Pending,
          filename: originalName,
          contentType,
          sizeBytes,
          kind: resolvePhiMediaUploadSessionKind(contentType),
          uploadPlanKind: resolvePhiMediaUploadPlanKind(plan.kind),
          // Recorded only where something will verify it; otherwise it is the client's claim, and
          // finalize would have no way to tell it apart from an established digest.
          checksumAlgorithm: verifies && sha256 ? "sha256" : null,
          checksumValue: verifies && sha256 ? sha256 : null,
          stagingStorageKey: storageKey,
          expiresAt,
          purpose: PhiMediaUploadPurpose.AddonAsset,
          purposeRef: { addonId, table, ownerId: String(ownerId), slot },
        });
        return { token, plan, expiresAt };
      } catch (error) {
        // A reservation with no session behind it is held by nothing and released by nothing, so it goes
        // back here rather than waiting for an expiry that has no row to expire.
        await releaseMediaSpaceReservation({ spaceId: space.id, bytes: sizeBytes }).catch(() => {});
        throw error;
      }
    },

    async finalize({ table, token, completion }) {
      const location = requireTable(table);
      const { session, ref } = await requireSession(token, table);
      const declared = requireSlot(table, ref.slot);

      /*
       * No "already done" answer: the row goes with the commit below, so a repeated call finds no
       * reservation and is refused like any other token that names none. It used to stay behind,
       * marked complete, so that a client whose answer was lost could ask again -- and every expiry
       * release read that row as a reservation still held and gave its bytes back a second time,
       * while the sweep took its key for a staged remain and deleted the finished file. A client
       * that lost the answer asks `list` whether the file is there, which is what the finished row
       * is for.
       */
      // Another finalize holds it; nothing here may touch the staged object or the reservation.
      const beingFinished = `Reservation ${token} is already being finished.`;
      if (session.status === PhiMediaUploadSessionStatus.Finalizing) {
        throw new PhisAddonAssetError(beingFinished);
      }
      if (new Date(session.expiresAt).getTime() <= Date.now()) {
        // Lapsed reservations are already discounted from the Space, and may since have been given to
        // somebody else; redeeming one now would charge bytes the quota no longer holds room for.
        await abortMediaUploadSessionByToken(token);
        throw new PhisAddonAssetError(`Reservation ${token} has expired.`);
      }
      const { space, profile, service } = await resolveSessionStore(session);
      /*
       * One finalize per session, as on the Media route, and taken before anything here can delete: the
       * duplicate check of a second call would find the first one's Asset and delete the object it names.
       * A proxied body must have been recorded as arrived.
       */
      const nothingDelivered = `Nothing has been delivered for reservation ${token}, so there is no file to finish.`;
      const proxied = isPhiMediaUploadBodyProxied(session.uploadPlanKind);
      const claimed = await claimMediaUploadSessionForFinalize(
        token,
        proxied ? PhiMediaUploadSessionStatus.Uploaded : null,
      );
      if (!claimed) {
        throw new PhisAddonAssetError(
          proxied && session.status !== PhiMediaUploadSessionStatus.Uploaded ? nothingDelivered : beingFinished,
        );
      }
      try {
        /*
         * What actually landed, asked of the storage rather than of the caller.
         *
         * A Provider that assembles parts does it in `completeUpload`; one that received the whole body
         * simply looks. `null` is how an unfinished upload tells itself apart from a finished one.
         */
        const stored = await service
          .completeUpload({ storageKey: session.stagingStorageKey, completion })
          .catch(() => null);
        if (!stored) {
          throw new PhisAddonAssetError(nothingDelivered);
        }
        if (stored.byteSize !== session.sizeBytes) {
          /*
           * The size was agreed before any bytes moved, and this is where it is held to. Accepting a
           * different one would make the ceiling advisory: reserve a kilobyte, deliver a gigabyte, be
           * charged for the kilobyte.
           */
          await service.deleteObject(session.stagingStorageKey).catch(() => {});
          await abortMediaUploadSessionByToken(token, { claimed: true });
          throw new PhisAddonAssetError(
            `Reservation ${token} was made for ${session.sizeBytes} bytes and ${stored.byteSize} arrived.`,
          );
        }

        /*
         * What the bytes say they are, against what the slot was told they would be.
         *
         * A floor and not a roof: text carries no signature, so bytes nothing recognises are accepted
         * rather than treated as proof of a lie. What it catches is the one that matters -- an executable
         * delivered into a slot that said it takes images.
         */
        const head = await service.readObjectHead(session.stagingStorageKey, SNIFF_BYTES).catch(() => null);
        const sniffed = head ? sniffPhiMediaContentType(head, session.contentType) : null;
        if (sniffed?.evidence === "signature" && sniffed.contentType !== session.contentType) {
          await service.deleteObject(session.stagingStorageKey).catch(() => {});
          await abortMediaUploadSessionByToken(token, { claimed: true });
          throw new PhisAddonAssetError(
            `Reservation ${token} was made for "${session.contentType}" and the bytes are a ` +
            `"${sniffed.contentType}".`,
          );
        }

        /*
         * The digest, settled the same way the upload route settles it.
         *
         * The session's own first: it was signed into the request, so the endpoint refused anything that did
         * not match, or Core hashed the body as it streamed. Failing that, whatever the Provider can attest
         * about the stored object -- an MD5 from a single-request ETag is evidence of an intact transfer and
         * is recorded as that, never compared. Where neither holds, nothing is recorded.
         */
        const settledChecksum = session.checksumAlgorithm && session.checksumValue
          ? { algorithm: session.checksumAlgorithm, value: session.checksumValue }
          : stored.checksum ?? null;
        if (
          session.checksumAlgorithm && session.checksumValue && stored.checksum &&
          (stored.checksum.algorithm !== session.checksumAlgorithm ||
            stored.checksum.value !== session.checksumValue)
        ) {
          await service.deleteObject(session.stagingStorageKey).catch(() => {});
          await abortMediaUploadSessionByToken(token, { claimed: true });
          throw new PhisAddonAssetError(
            `Reservation ${token} was signed for ${session.checksumAlgorithm}:${session.checksumValue} and the ` +
            `stored object carries ${stored.checksum.algorithm}:${stored.checksum.value}.`,
          );
        }

        /*
         * Duplicate detection, which this path did not do.
         *
         * The upload route refuses a body whose digest already names an Asset in the same Space, and there is
         * no reason an Add-on's upload should be the exception: it would mean the same file stored twice,
         * charged twice against the Space, with nothing able to tell the two rows apart. Scoped to this
         * Space, as the route's is, and only for digests strong enough to answer the question --
         * `getMediaAssetBySiteAndChecksum` decides that.
         *
         * The existing Asset is named rather than reused. Pointing this slot at an Asset the Add-on did not
         * upload is a decision about custody, not a saving.
         */
        if (settledChecksum) {
          const existing = await getMediaAssetBySiteAndChecksum(siteId, space.id, settledChecksum);
          if (existing) {
            await service.deleteObject(session.stagingStorageKey).catch(() => {});
            await abortMediaUploadSessionByToken(token, { claimed: true });
            throw new PhisAddonAssetError(
              `What was delivered for reservation ${token} is already stored in this Space as Asset ` +
              `${existing.id}.`,
            );
          }
        }

        const linked = await withTransaction(async (client) => {
          const asset = await createMediaAsset({
            siteId,
            spaceId: space.id,
            spaceKind: PhisMediaSpaceKind.Addon,
            createdByUserId: input.actorUserId,
            storageProfileId: profile.id,
            storageKey: session.stagingStorageKey,
            originalName: session.filename,
            contentType: session.contentType,
            bytes: stored.byteSize,
            // Settled above, where it is also compared against what is already in the Space.
            checksumAlgorithm: settledChecksum?.algorithm ?? null,
            checksumValue: settledChecksum?.value ?? null,
            deliveryPolicy: DELIVERY_POLICIES[declared.delivery ?? "public"],
          }, client);
          if (!asset) {
            throw new PhisAddonAssetError("The Media Asset could not be created.");
          }
          const link = await linkPhisAddonAsset(client, {
            location, siteId, ownerId: ref.ownerId, slot: ref.slot,
            mediaAssetId: asset.id,
            single: declared.cardinality === "one",
            announceTo: input.announcesChanges ? addonId : undefined,
          });
          if (declared.mirrorColumn) {
            // In the same transaction as the link, because they say the same thing. The path carries the
            // cache revision, which is why it is the path and not the id that is kept.
            await writePhisAddonAssetMirror(client, location, {
              siteId,
              ownerId: ref.ownerId,
              keyColumn: ownerKeyColumn(table),
              column: declared.mirrorColumn,
              path: resolvePhiMediaDeliveryUrl({
                id: asset.id,
                deliveryRevision: asset.deliveryRevision,
              }),
            });
          }
          // Reservation becomes usage in the same act that creates the row it paid for, and the session
          // row goes with it: while it exists its bytes are reserved, once gone they are used. A session an
          // expiry release took in the meantime is no longer there to commit, and the whole act is refused.
          await commitMediaUploadSessionWithDb(client, token);
          return link;
        }).catch(async (error: unknown) => {
          // Nothing points at the staged object now; give it and whatever reservation is left back.
          await service.deleteObject(session.stagingStorageKey).catch(() => {});
          await abortMediaUploadSessionByToken(token, { claimed: true }).catch(() => {});
          throw error;
        });

        // The displaced file, removed after the row that pointed at it is gone. Media's own delete takes
        // the object and the Space's figures with it.
        if (linked.supersededMediaAssetId != null) {
          await release(space.id, linked.supersededMediaAssetId);
        }
        const row = await readPhisAddonAsset(getPool(), location, { siteId, id: linked.id });
        if (!row) {
          throw new PhisAddonAssetError(`Asset ${linked.id} vanished between writing and reading it.`);
        }
        return view(row);
      } catch (error) {
        // Where the session was torn down this finds no row; otherwise the upload can be finished again.
        await releaseMediaUploadSessionFinalizeClaim(token, session.status).catch(() => {});
        throw error;
      }
    },

    async put({ table, ownerId, slot, contentType, bytes, fileName }) {
      const location = requireTable(table);
      const declared = requireSlot(table, slot);
      if (!(bytes instanceof Uint8Array)) {
        throw new PhisAddonAssetError("put takes the file as bytes (a Uint8Array).");
      }
      const size = bytes.byteLength;
      if (size === 0) {
        throw new PhisAddonAssetError("A file must have at least one byte.");
      }
      // The bytes are in memory already, which is what the hard ceiling is for; the other two are the
      // ones `begin` holds a reservation to.
      if (size > PHIS_ASSET_PUT_MAX_BYTES) {
        throw new PhisAddonAssetError(
          `put takes at most ${PHIS_ASSET_PUT_MAX_BYTES} bytes; this is ${size}. Use begin and finalize for a larger file.`,
        );
      }
      if (size > declared.maxBytes) {
        throw new PhisAddonAssetError(`Slot "${slot}" takes at most ${declared.maxBytes} bytes; this is ${size}.`);
      }
      const maxObjectBytes = (await ensureSiteMediaConfig(siteId)).maxObjectBytes;
      if (size > maxObjectBytes) {
        throw new PhisAddonAssetError(`Object is ${size} bytes; this Site allows ${maxObjectBytes}.`);
      }
      if (!declared.contentTypes.includes(contentType)) {
        throw new PhisAddonAssetError(
          `Slot "${slot}" takes ${declared.contentTypes.join(", ")}; this is "${contentType}".`,
        );
      }
      // The row's authority where there is an actor, the Add-on's own where Core runs it on its own
      // account; an unsigned hook holds neither and is refused here.
      await requireSlotAuthority(table, [declared], ownerId, "update");

      const body = Buffer.from(bytes.buffer, bytes.byteOffset, size);
      const sha256 = createHash("sha256").update(body).digest("hex");
      const { space, profile, service } = await resolveSpace();
      const mediaConfig = await ensureSiteMediaConfig(siteId);
      const inspection = await inspectPhiMediaObject({
        body, declaredContentType: contentType, space, mediaConfig,
      });
      if (!inspection.ok) {
        throw new PhisAddonAssetError(inspection.message);
      }
      if (inspection.contentType !== contentType) {
        throw new PhisAddonAssetError(
          `put was told "${contentType}" and the bytes are a "${inspection.contentType}".`,
        );
      }

      /*
       * What is already stored under this digest, and where it hangs. The same bytes in this very slot of
       * this very row are the file that is wanted: answered, nothing written. Anywhere else the answer
       * is `finalize`'s -- named and refused -- so there is one rule for a duplicate and not two.
       */
      const answerForExisting = async (existingId: number) => {
        const here = (await readPhisAddonAssets(getPool(), location, { siteId, ownerId, slot }))
          .find((row) => row.mediaAssetId === existingId);
        if (here) {
          return view(here);
        }
        throw new PhisAddonAssetError(
          `These bytes are already stored in this Add-on's Space as Asset ${existingId}, for another row or slot.`,
        );
      };
      const earlier = await getMediaAssetBySiteAndChecksum(siteId, space.id, { algorithm: "sha256", value: sha256 });
      if (earlier) {
        return answerForExisting(earlier.id);
      }

      const originalName = (fileName?.trim() || `${slot}-${randomUUID()}`).slice(0, 255);
      const storageKey = service.createStorageKey({ siteKey });
      // Early answers so a body is not written just to be refused; the reservation below decides.
      const quota = resolveEffectiveMediaQuotaBytes(space, mediaConfig);
      if (await isSiteMediaFullFor(siteId, size)) {
        throw new PhisAddonAssetError(noRoomMessage("site-full"));
      }
      if (quota !== null && space.usedBytes + space.reservedBytes + size > quota) {
        throw new PhisAddonAssetError(noRoomMessage("space-full"));
      }
      let written = false;
      try {
        /*
         * The object is written before the transaction: the reservation locks the Site's media limit, which
         * every upload of the Site takes, so nothing may wait for a Provider while holding it. The object
         * outlives a refusal or a failure below, and each of those deletes it.
         */
        const stored = await service.putObject({
          storageKey,
          body,
          contentType,
          metadata: { siteKey, filename: originalName },
        });
        written = true;
        const outcome = await withTransaction(async (client) => {
          const raced = await lockAndFindPhisAddonSpaceAssetByDigest(client, { siteId, spaceId: space.id, sha256 });
          if (raced !== null) {
            return { raced };
          }
          // Booked in this transaction, so a failure anywhere below gives the room back with the rest.
          const reservation = await reserveMediaSpaceQuota({ spaceId: space.id, bytes: size }, client);
          if (reservation !== "reserved") {
            throw new PhisAddonAssetError(noRoomMessage(reservation));
          }
          const asset = await createMediaAsset({
            siteId,
            spaceId: space.id,
            spaceKind: PhisMediaSpaceKind.Addon,
            // The Add-on made it, with an actor in the request or without one. `created_by_user_id` names
            // a user, so it stays empty and the Add-on is named in `meta`.
            createdByUserId: null,
            storageProfileId: profile.id,
            storageKey: stored.storageKey,
            originalName,
            contentType,
            bytes: stored.byteSize,
            checksumAlgorithm: "sha256",
            checksumValue: sha256,
            width: inspection.width,
            height: inspection.height,
            blurDataUrl: inspection.blurDataUrl,
            meta: { source: "addon", addonId },
            deliveryPolicy: DELIVERY_POLICIES[declared.delivery ?? "public"],
          }, client);
          if (!asset) {
            throw new PhisAddonAssetError("The Media Asset could not be created.");
          }
          await commitMediaSpaceBytes(client, { spaceId: space.id, bytes: stored.byteSize });
          const link = await linkPhisAddonAsset(client, {
            location, siteId, ownerId, slot,
            mediaAssetId: asset.id,
            single: declared.cardinality === "one",
            announceTo: input.announcesChanges ? addonId : undefined,
          });
          if (declared.mirrorColumn) {
            await writePhisAddonAssetMirror(client, location, {
              siteId,
              ownerId,
              keyColumn: ownerKeyColumn(table),
              column: declared.mirrorColumn,
              path: resolvePhiMediaDeliveryUrl({ id: asset.id, deliveryRevision: asset.deliveryRevision }),
            });
          }
          return { link };
        }).catch((error: unknown) => {
          // A row that is not there, or an id the key's type cannot hold, is the caller's mistake.
          const code = (error as { code?: unknown } | null)?.code;
          if (code === "23503" || code === "22P02" || code === "22003") {
            throw new PhisAddonAssetError(`Row ${String(ownerId)} of "${table}" does not exist.`);
          }
          throw error;
        });
        if ("raced" in outcome) {
          // The same bytes were recorded meanwhile; the object written here is nobody's.
          await service.deleteObject(storageKey).catch(() => {});
          written = false;
          return answerForExisting(outcome.raced!);
        }
        // The displaced file, removed after the row that pointed at it is gone, as `finalize` does.
        if (outcome.link.supersededMediaAssetId != null) {
          await release(space.id, outcome.link.supersededMediaAssetId);
        }
        const row = await readPhisAddonAsset(getPool(), location, { siteId, id: outcome.link.id });
        if (!row) {
          throw new PhisAddonAssetError(`Asset ${outcome.link.id} vanished between writing and reading it.`);
        }
        return view(row);
      } catch (error) {
        // The object outlives the failure of the transaction; nothing points at it.
        if (written) {
          await service.deleteObject(storageKey).catch(() => {});
        }
        throw error;
      }
    },

    async abandon({ table, token }) {
      requireTable(table);
      /*
       * Giving up something that is already gone is not an error.
       *
       * A client that abandons twice, or abandons what has expired, has arrived at the state it asked
       * for. Answering with a failure there would make the tidy path less safe to take than not taking
       * it, which is the wrong way round for the call that exists to keep things tidy.
       */
      const session = await getMediaUploadSessionByToken(token);
      const ref = session?.purposeRef as { addonId?: string; table?: string } | null | undefined;
      if (
        !session
        || session.siteId !== siteId
        || session.purpose !== PhiMediaUploadPurpose.AddonAsset
        || ref?.addonId !== addonId
        || ref?.table !== table
        || session.actorUserId !== input.actorUserId
        // A finalize holds it, and the staged object is the one its Asset will name.
        || session.status === PhiMediaUploadSessionStatus.Finalizing
      ) {
        return false;
      }
      const { service } = await resolveSessionStore(session);
      await service.deleteObject(session.stagingStorageKey).catch(() => {});
      // Removes the row and gives its reservation back in one statement.
      return abortMediaUploadSessionByToken(token);
    },

    async list({ table, ownerId, slot }) {
      const location = requireTable(table);
      // Without a slot the answer spans every slot, so it takes every slot's role.
      const slots = slot !== undefined
        ? [requireSlot(table, slot)]
        : schema!.tables.find((entry) => entry.name === table)!.assets ?? [];
      await requireSlotAuthority(table, slots, ownerId, "read");
      const rows = await readPhisAddonAssets(getPool(), location, { siteId, ownerId, slot });
      return rows.map(view);
    },

    /*
     * A signed address for one file of the Add-on's slots, for a slot whose delivery keeps it from the
     * public. Reading the file is reading the row: the slot's roles and the row's read authority apply as
     * for `list`, and a job's system authority passes them as the Add-on's own. `null` for a file that is not
     * there and where its storage cannot presign.
     */
    async signedDownloadUrl(options) {
      if (input.unauthenticated) {
        throw new PhisAddonAssetError("An unverified hook gets no signed download address.");
      }
      const request = readPhisSignedDownloadOptions(options);
      if (typeof request === "string") {
        throw new PhisAddonAssetError(request);
      }
      const location = requireTable(options.table);
      // A file is addressed by a generated key; anything else names nothing.
      if (!/^\d+$/u.test(String(options.id))) {
        return null;
      }
      const row = await readPhisAddonAsset(getPool(), location, { siteId, id: options.id });
      if (!row) {
        return null;
      }
      await requireSlotAuthority(options.table, [requireSlot(options.table, row.slot)], row.ownerId, "read");
      const asset = await getMediaAssetBySiteAndId(siteId, row.mediaAssetId);
      const space = await ensureAddonMediaSpace(siteId, addonId);
      // The link table is the Add-on's own; a file outside its Space would be a fault in Core, and names nothing.
      if (!asset || asset.spaceId !== space.id) {
        return null;
      }
      const profile = await getMediaStorageProfile(siteId, asset.storageProfileId);
      if (!profile) {
        return null;
      }
      return createPhisSignedDownload({
        profile, siteKey, storageKey: asset.storageKey, contentType: row.contentType, fileName: row.originalName, request,
      });
    },

    async remove({ table, id }) {
      const location = requireTable(table);
      /*
       * A file is addressed by a generated key, so anything that is not one names nothing.
       *
       * Answered here rather than by the database, which would raise on the type instead: an Add-on
       * passing a path segment straight through would then get an error about bigint syntax where the
       * contract promises "not there is not an error".
       */
      if (!/^\d+$/u.test(String(id))) {
        return false;
      }
      /*
       * The row is found before it is judged, because the argument names the file and the authority is
       * the row's. Absent answers `false` the way it always has: "may I" about something that is not
       * there has no other honest answer, and reporting it as a refusal would say that it exists.
       */
      const existing = await readPhisAddonAsset(getPool(), location, { siteId, id });
      if (!existing) {
        return false;
      }
      // Taking a file out of a slot changes the row, the same act `begin` is measured against.
      await requireSlotAuthority(table, [requireSlot(table, existing.slot)], existing.ownerId, "update");
      // The link first, the file second: a failure there leaves a file nobody points at, which is
      // findable, rather than a row pointing at nothing, which is not.
      // Only a slot that holds one file has a mirror column.
      const mirror = requireSlot(table, existing.slot).mirrorColumn;
      const mediaAssetId = await withTransaction(async (client) => {
        const unlinked = await unlinkPhisAddonAsset(client, location, {
          siteId, id, announceTo: input.announcesChanges ? addonId : undefined,
        });
        if (unlinked != null && mirror) {
          // With the unlink: a file put into the slot meanwhile writes the mirror after this, never before.
          await writePhisAddonAssetMirror(client, location, {
            siteId, ownerId: existing.ownerId, keyColumn: ownerKeyColumn(table), column: mirror, path: null,
          });
        }
        return unlinked;
      });
      if (mediaAssetId == null) {
        return false;
      }
      const space = await ensureAddonMediaSpace(siteId, addonId);
      await release(space.id, mediaAssetId);
      return true;
    },

    async usage() {
      const space = await ensureAddonMediaSpace(siteId, addonId);
      const config = await ensureSiteMediaConfig(siteId);
      // The effective ceiling after inheritance, because that is the one that gets applied.
      const quotaBytes = resolveEffectiveMediaQuotaBytes(space, config);
      return {
        bytes: space.usedBytes,
        /*
         * The live figure, discounting reservations that have lapsed -- the same one the reserve
         * statement compares against. Reporting the raw column would show an Add-on as full on the
         * strength of transfers nobody is still making, and the next `begin` would then succeed
         * against a ceiling this said there was no room under.
         */
        reservedBytes: space.reservedBytes,
        // `null` is no limit; an explicit `0` is a revocation and stays a `0`.
        quotaBytes,
        availableBytes: availableMediaBytes({
          quotaBytes, heldBytes: space.usedBytes + space.reservedBytes, siteRoomBytes: await readSiteMediaRoomFor(siteId),
        }),
      };
    },
  } satisfies PhisAssetsCapabilityV1);
}
