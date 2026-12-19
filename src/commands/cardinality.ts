import { TABLE_META, TYPE_TABLE } from "../schema.js";
import type { KeyType } from "../types.js";
import type { Ctx } from "./spec.js";

export type AggregateType = Exclude<KeyType, "none" | "string">;

const NO_META_ROW = 0;

const NOT_YET_COUNTED = null;

interface CardRow {
  readonly card: number | null;
}

const storedCardinality = (ctx: Ctx, key: Uint8Array): number | null | undefined =>
  ctx.store.meta.byKey<CardRow>("SELECT card FROM meta", key).toArray()[0]?.card;

const countOnceAndRemember = (ctx: Ctx, key: Uint8Array, type: AggregateType): void => {
  ctx.store.meta.byKey(
    `UPDATE ${TABLE_META}
        SET card = (SELECT COUNT(*) FROM ${TYPE_TABLE[type]} WHERE key = ?)`,
    key,
    key,
  );
};

export const cardinality = (ctx: Ctx, key: Uint8Array, type: AggregateType): number => {
  const stored = storedCardinality(ctx, key);
  if (stored === undefined) return NO_META_ROW;
  if (stored !== NOT_YET_COUNTED) return stored;
  countOnceAndRemember(ctx, key, type);
  return storedCardinality(ctx, key) ?? NO_META_ROW;
};

export const addToCardinality = (
  ctx: Ctx,
  key: Uint8Array,
  type: AggregateType,
  delta: number,
): number => {
  ctx.store.addCardinality(key, type, delta);
  return cardinality(ctx, key, type);
};

export const setCardinality = (ctx: Ctx, key: Uint8Array, total: number): void => {
  ctx.store.meta.byKey("UPDATE meta SET card = ?", key, total);
};

export const forgetCardinality = (ctx: Ctx, key: Uint8Array): void => {
  ctx.store.meta.byKey("UPDATE meta SET card = NULL", key);
};

export const dropKeyWhenEmpty = (ctx: Ctx, key: Uint8Array, remaining: number): void => {
  if (remaining <= 0) ctx.store.drop(key);
};
