import { revalidatePath, revalidateTag } from "next/cache";
import { applyContrib, applyCorrection, pricesText, type Contribution, type PendingCorrection } from "@/lib/contrib";
import { LOCALES } from "@/lib/i18n";
import { CONTRIB_KEY, CORRECTION_KEY, redis } from "@/lib/redis";
import { esc, GONE, reviewForm, reviewPage } from "@/lib/review-page";
import { poolPagePath } from "@/lib/slug";
import { findPool, USER_POOLS_TAG } from "@/lib/user-pools";

export const runtime = "nodejs";

const REMOVAL_FR = { closed: "fermée définitivement", missing: "n'existe pas", private: "pas une piscine publique" };

async function load(id: string | null, token: string | null): Promise<PendingCorrection | null> {
  const db = redis();
  if (!db || !id || !token) return null;
  const entry = await db.hget<PendingCorrection>(CORRECTION_KEY, id);
  return entry && entry.token === token ? entry : null;
}

// GET n'agit pas : les messageries ouvrent parfois les liens d'un e-mail toutes seules.
export async function GET(req: Request) {
  const url = new URL(req.url);
  const id = url.searchParams.get("id");
  const token = url.searchParams.get("token");
  const entry = await load(id, token);
  const source = entry && (await findPool(entry.poolId));
  if (!entry || !source) return reviewPage(GONE, 404);
  const db = redis()!;
  const before = entry.applied
    ? (entry.applied.prev ?? undefined)
    : ((await db.hget<Contribution>(CONTRIB_KEY, source.id)) ?? undefined);
  const pool = applyContrib(source, before);
  const rows: Array<[string, string]> = [["Piscine", `${pool.name} (${pool.city}, ${pool.country})`]];
  if (entry.hours) rows.push(["Horaires actuels", pool.hours ?? "—"], ["Horaires proposés", entry.hours]);
  if (entry.prices || entry.free) {
    rows.push(
      [
        "Tarifs actuels",
        pool.prices
          ? pricesText(pool.prices, pool.country)
          : (pool.charge ?? (pool.fee === false ? "gratuit" : pool.fee ? "payant" : "—")),
      ],
      ["Tarifs proposés", entry.prices ? pricesText(entry.prices, pool.country) : "gratuit"],
    );
  }
  if (entry.closure) rows.push(["Fermeture temporaire", `du ${entry.closure.from} au ${entry.closure.to}`]);
  if (entry.address) rows.push(["Adresse actuelle", pool.address ?? "—"], ["Adresse proposée", entry.address]);
  if (entry.phone) rows.push(["Téléphone actuel", pool.phone ?? "—"], ["Téléphone proposé", entry.phone]);
  if (entry.website) rows.push(["Site actuel", pool.website ?? "—"], ["Site proposé", entry.website]);
  if (entry.removal) rows.push(["À retirer du site", REMOVAL_FR[entry.removal]]);
  const link = `<p><a href="${esc(poolPagePath("fr", pool))}" target="_blank">Voir la fiche</a></p>`;
  return entry.applied
    ? reviewForm("Correction déjà en ligne", rows, id!, token!, link, [
        ["undo", "Annuler la correction"],
        ["keep", "Garder"],
      ])
    : reviewForm("Correction proposée", rows, id!, token!, link);
}

export async function POST(req: Request) {
  const form = await req.formData();
  const id = form.get("id")?.toString() ?? null;
  const token = form.get("token")?.toString() ?? null;
  const entry = await load(id, token);
  const db = redis();
  const source = entry && (await findPool(entry.poolId));
  if (!entry || !db || !source) return reviewPage(GONE, 404);

  const current = (await db.hget<Contribution>(CONTRIB_KEY, source.id)) ?? undefined;
  if (entry.applied) {
    if (form.get("action") !== "undo") {
      await db.hdel(CORRECTION_KEY, id!);
      return reviewPage("<p>Correction conservée.</p>");
    }
    if (current?.at !== entry.applied.at) {
      return reviewPage("<p>La fiche a changé depuis : rien n'a été annulé, corrigez-la à la main.</p>", 409);
    }
    await db.hdel(CORRECTION_KEY, id!);
    if (entry.applied.prev) await db.hset(CONTRIB_KEY, { [source.id]: entry.applied.prev });
    else await db.hdel(CONTRIB_KEY, source.id);
    for (const l of LOCALES) revalidatePath(poolPagePath(l, source));
    return reviewPage(`<p>Correction annulée : <a href="${esc(poolPagePath("fr", source))}">${esc(source.name)}</a>.</p>`);
  }

  await db.hdel(CORRECTION_KEY, id!);
  if (form.get("action") !== "approve") return reviewPage("<p>Correction refusée et supprimée.</p>");

  const next = applyCorrection(current, entry);
  await db.hset(CONTRIB_KEY, { [source.id]: next });
  if (entry.removal) revalidateTag(USER_POOLS_TAG, { expire: 0 });
  for (const l of LOCALES) revalidatePath(poolPagePath(l, source));
  return reviewPage(
    `<p>Correction appliquée : <a href="${esc(poolPagePath("fr", source))}">${esc(source.name)}</a>.</p>`,
  );
}
