"use client";

import { useMemo, useState, type ReactNode } from "react";
import {
  ToolActionButton,
  ToolAddButton,
  ToolBadge,
  ToolCard,
  ToolCodeOutput,
  ToolHeader,
  ToolInfoPanel,
  ToolInput,
  ToolLabel,
  ToolPage,
  ToolRemoveButton,
  ToolSelect,
  ToolTextarea,
} from "@/components/tool-ui";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";

import type { ToolItem } from "@/lib/tools";

/* 타입 */

const FIELD_TYPES = ["string", "number", "boolean", "date", "objectId", "null", "object"] as const;
type FieldType = (typeof FIELD_TYPES)[number];

interface Field {
  path: string;
  type: FieldType;
  isArray: boolean;
  // 객체 배열 안의 필드라면 그 배열의 경로
  arrayParent?: string;
}

const OPERATORS = ["$eq", "$ne", "$gt", "$gte", "$lt", "$lte", "$in", "$nin", "$all", "$regex", "$exists", "$size", "$type"] as const;
type Operator = (typeof OPERATORS)[number];

interface Condition {
  kind: "condition";
  id: number;
  field: string;
  operator: Operator;
  value: string;
}

interface Group {
  kind: "group";
  id: number;
  logic: "$and" | "$or";
  // 하위 조건이 기준으로 삼는 객체 배열 경로
  scope?: string;
  isElemMatch: boolean;
  children: FilterNode[];
}

type FilterNode = Condition | Group;

interface SortItem {
  id: number;
  field: string;
  direction: 1 | -1;
}

interface Projection {
  mode: "include" | "exclude";
  fields: string[];
  hideId: boolean;
}

const ACCUMULATORS = ["$sum", "$avg", "$min", "$max", "$first", "$last", "$push", "$addToSet", "count"] as const;
type AccumulatorOperator = (typeof ACCUMULATORS)[number];

interface Accumulator {
  id: number;
  name: string;
  operator: AccumulatorOperator;
  field: string;
}

const STAGE_TYPES = ["$match", "$group", "$sort", "$project", "$unwind", "$lookup", "$skip", "$limit", "$count"] as const;
type StageType = (typeof STAGE_TYPES)[number];

interface Stage {
  id: number;
  type: StageType;
  filter: Group;
  groupBy: string[];
  accumulators: Accumulator[];
  sort: SortItem[];
  projection: Projection;
  unwindPath: string;
  preserveEmpty: boolean;
  lookup: { from: string; localField: string; foreignField: string; as: string };
  amount: string;
  countName: string;
}

// mongosh 출력에서 따옴표 없이 그대로 써야 하는 값
class Raw {
  constructor(readonly code: string) {}
}

type QueryValue = string | number | boolean | null | Raw | QueryValue[] | QueryObject;
interface QueryObject {
  [key: string]: QueryValue;
}

/* 상수 */

const SAMPLE_TEMPLATE = `{
  "_id": { "$oid": "65f1a2b3c4d5e6f7a8b9c0d1" },
  "name": "kim",
  "age": 29,
  "active": true,
  "createdAt": { "$date": "2026-01-15T09:00:00Z" },
  "address": { "city": "Seoul", "zip": "04524" },
  "tags": ["vip"],
  "orders": [{ "status": "paid", "amount": 42000 }]
}`;

const DEFAULT_COLLECTION = "users";
const INDENT = "  ";
const INLINE_WIDTH = 60;
const OBJECT_ID_PATTERN = /^[0-9a-fA-F]{24}$/;
const IDENTIFIER_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const BASE_OPERATORS: Operator[] = ["$eq", "$ne", "$in", "$nin", "$exists", "$type"];
const COMPARE_OPERATORS: Operator[] = ["$gt", "$gte", "$lt", "$lte"];

/* 유틸 */

let lastId = 0;
function nextId(): number {
  lastId += 1;
  return lastId;
}

function pick<T extends string>(options: readonly T[], value: string, fallback: T): T {
  return options.find((option) => option === value) ?? fallback;
}

function updateById<T extends { id: number }>(list: T[], id: number, patch: Partial<T>): T[] {
  return list.map((item) => (item.id === id ? { ...item, ...patch } : item));
}

function removeById<T extends { id: number }>(list: T[], id: number): T[] {
  return list.filter((item) => item.id !== id);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/* mongosh 출력 파싱 */

// 주석과 공백, 문자열, 정규식, 숫자, 식별자, 기호 순서
const SHELL_TOKEN_PATTERN =
  /(\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|(\/(?:\\.|[^/\\\n])+\/[a-z]*)|(-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)|(-?[\p{L}_$][\p{L}\p{M}\p{N}_$]*)|([{}[\]():,])/uy;

interface ShellToken {
  kind: "string" | "regex" | "number" | "word" | "symbol";
  text: string;
  position: number;
}

const SHELL_TOKEN_KINDS: ShellToken["kind"][] = ["string", "regex", "number", "word", "symbol"];

const SHELL_LITERALS = new Map<string, unknown>([
  ["true", true],
  ["false", false],
  ["null", null],
  ["undefined", null],
  ["NaN", null],
  ["Infinity", null],
  ["-Infinity", null],
]);

// 타입 판별에 쓰는 Extended JSON 키
const SHELL_WRAPPERS = new Map<string, string>([
  ["ObjectId", "$oid"],
  ["ISODate", "$date"],
  ["Date", "$date"],
  ["NumberLong", "$numberLong"],
  ["Long", "$numberLong"],
  ["NumberInt", "$numberInt"],
  ["Int32", "$numberInt"],
  ["NumberDecimal", "$numberDecimal"],
  ["Decimal128", "$numberDecimal"],
  ["Double", "$numberDouble"],
]);

function unquote(text: string): string {
  const escapes: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f" };
  return text
    .slice(1, -1)
    .replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (_, body: string) =>
      body.length > 1 ? String.fromCharCode(parseInt(body.slice(1), 16)) : (escapes[body] ?? body),
    );
}

function tokenizeShell(text: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  const pattern = new RegExp(SHELL_TOKEN_PATTERN);
  while (pattern.lastIndex < text.length) {
    const position = pattern.lastIndex;
    const match = pattern.exec(text);
    if (!match) {
      throw new Error(`${position + 1}번째 문자를 해석할 수 없습니다`);
    }
    const index = SHELL_TOKEN_KINDS.findIndex((_, offset) => match[offset + 2] !== undefined);
    if (index >= 0) {
      tokens.push({ kind: SHELL_TOKEN_KINDS[index], text: match[index + 2], position });
    }
  }
  return tokens;
}

// 입력을 실행하지 않고 값만 읽는다 (eval 사용 금지)
function parseShell(text: string): unknown {
  const tokens = tokenizeShell(text);
  let cursor = 0;

  const fail = (token?: ShellToken): never => {
    throw new Error(token ? `${token.position + 1}번째 문자 근처의 '${token.text}'` : "입력이 중간에 끝났습니다");
  };
  const take = (): ShellToken => {
    const token = tokens[cursor] ?? fail();
    cursor += 1;
    return token;
  };
  const accept = (symbol: string): boolean => {
    const token = tokens[cursor];
    if (token?.kind !== "symbol" || token.text !== symbol) {
      return false;
    }
    cursor += 1;
    return true;
  };
  const expect = (symbol: string) => {
    if (!accept(symbol)) {
      fail(tokens[cursor]);
    }
  };

  // 마지막 쉼표를 허용하는 목록
  const readList = <T,>(close: string, readItem: () => T): T[] => {
    const items: T[] = [];
    while (!accept(close)) {
      items.push(readItem());
      if (!accept(",")) {
        expect(close);
        break;
      }
    }
    return items;
  };

  const readEntry = (): [string, unknown] => {
    const key = take();
    if (key.kind === "symbol" || key.kind === "regex") {
      fail(key);
    }
    expect(":");
    return [key.kind === "string" ? unquote(key.text) : key.text, readValue()];
  };

  const readCall = (token: ShellToken): unknown => {
    let name = token.text;
    if (name === "new") {
      name = take().text;
    }
    expect("(");
    const values = readList(")", readValue);
    const wrapper = SHELL_WRAPPERS.get(name);
    // UUID, BinData 처럼 대응 타입이 없으면 첫 값만 남긴다
    return wrapper ? { [wrapper]: values[0] ?? "" } : (values[0] ?? name);
  };

  const readValue = (): unknown => {
    const token = take();
    if (token.kind === "string") {
      return unquote(token.text);
    }
    if (token.kind === "regex") {
      return token.text;
    }
    if (token.kind === "number") {
      return Number(token.text);
    }
    if (token.kind === "word") {
      return SHELL_LITERALS.has(token.text) ? SHELL_LITERALS.get(token.text) : readCall(token);
    }
    if (token.text === "{") {
      return Object.fromEntries(readList("}", readEntry));
    }
    if (token.text === "[") {
      return readList("]", readValue);
    }
    return fail(token);
  };

  // find() 결과를 그대로 복사하면 문서가 여러 개 이어질 수 있다
  const documents: unknown[] = [];
  while (cursor < tokens.length) {
    documents.push(readValue());
    accept(",");
  }
  return documents.length === 1 ? documents[0] : documents;
}

function parseDocuments(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return parseShell(text);
  }
}

/* 템플릿 분석 */

function detectType(value: unknown): FieldType {
  if (value === null) {
    return "null";
  }
  if (typeof value === "number") {
    return "number";
  }
  if (typeof value === "boolean") {
    return "boolean";
  }
  if (isRecord(value)) {
    if ("$oid" in value) {
      return "objectId";
    }
    if ("$date" in value) {
      return "date";
    }
    if ("$numberLong" in value || "$numberInt" in value || "$numberDecimal" in value || "$numberDouble" in value) {
      return "number";
    }
    return "object";
  }
  return "string";
}

function addField(fields: Map<string, Field>, field: Field) {
  const existing = fields.get(field.path);
  if (!existing) {
    fields.set(field.path, field);
    return;
  }
  // 문서마다 타입이 다르면 null 이 아닌 쪽을 채택
  const type = existing.type === "null" ? field.type : existing.type;
  fields.set(field.path, { ...existing, type, isArray: existing.isArray || field.isArray });
}

function walkDocument(document: Record<string, unknown>, fields: Map<string, Field>, prefix: string, arrayParent?: string) {
  for (const [key, value] of Object.entries(document)) {
    const path = prefix ? `${prefix}.${key}` : key;
    const isArray = Array.isArray(value);
    const samples: unknown[] = Array.isArray(value) ? value : [value];
    const type = samples.length > 0 ? detectType(samples[0]) : "null";
    addField(fields, { path, type, isArray, arrayParent });

    if (type !== "object") {
      continue;
    }
    for (const sample of samples) {
      if (isRecord(sample)) {
        walkDocument(sample, fields, path, isArray ? path : arrayParent);
      }
    }
  }
}

function parseTemplate(text: string): { fields: Field[]; error: string } {
  if (!text.trim()) {
    return { fields: [], error: "" };
  }
  try {
    const parsed = parseDocuments(text);
    const documents = (Array.isArray(parsed) ? parsed : [parsed]).filter(isRecord);
    if (documents.length === 0) {
      return { fields: [], error: "JSON 객체 또는 객체 배열을 입력해 주세요." };
    }
    const fields = new Map<string, Field>();
    for (const document of documents) {
      walkDocument(document, fields, "");
    }
    return { fields: [...fields.values()], error: "" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { fields: [], error: `문서 파싱 실패: ${message}` };
  }
}

/* mongosh 직렬화 */

function formatKey(key: string): string {
  return IDENTIFIER_PATTERN.test(key) ? key : JSON.stringify(key);
}

function formatValue(value: QueryValue, depth = 0): string {
  if (value instanceof Raw) {
    return value.code;
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }

  const isList = Array.isArray(value);
  const entries = Array.isArray(value)
    ? value.map((item) => formatValue(item, depth + 1))
    : Object.entries(value).map(([key, item]) => `${formatKey(key)}: ${formatValue(item, depth + 1)}`);
  const [open, close] = isList ? ["[", "]"] : ["{", "}"];

  if (entries.length === 0) {
    return `${open}${close}`;
  }

  const inline = isList ? `[${entries.join(", ")}]` : `{ ${entries.join(", ")} }`;
  if (inline.length <= INLINE_WIDTH && !inline.includes("\n")) {
    return inline;
  }

  const padding = INDENT.repeat(depth + 1);
  return `${open}\n${padding}${entries.join(`,\n${padding}`)}\n${INDENT.repeat(depth)}${close}`;
}

/* 필터 생성 */

function operatorsFor(field: Field): Operator[] {
  const operators = [...BASE_OPERATORS];
  if (field.type === "number" || field.type === "date" || field.type === "string" || field.type === "objectId") {
    operators.push(...COMPARE_OPERATORS);
  }
  if (field.type === "string") {
    operators.push("$regex");
  }
  if (field.isArray) {
    operators.push("$all", "$size");
  }
  return operators;
}

function parseScalar(text: string, type: FieldType): { value?: QueryValue; error?: string } {
  const trimmed = text.trim();
  if (type === "null") {
    return { value: null };
  }
  if (type === "string") {
    return { value: text };
  }
  if (!trimmed) {
    return { error: "값이 비어 있습니다" };
  }
  if (type === "number") {
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? { value: parsed } : { error: `숫자가 아닙니다: ${trimmed}` };
  }
  if (type === "boolean") {
    return trimmed === "true" || trimmed === "false" ? { value: trimmed === "true" } : { error: "true 또는 false 를 입력해 주세요" };
  }
  if (type === "date") {
    return Number.isNaN(Date.parse(trimmed))
      ? { error: `날짜 형식이 아닙니다: ${trimmed}` }
      : { value: new Raw(`ISODate(${JSON.stringify(trimmed)})`) };
  }
  if (type === "objectId") {
    return OBJECT_ID_PATTERN.test(trimmed)
      ? { value: new Raw(`ObjectId(${JSON.stringify(trimmed)})`) }
      : { error: "ObjectId 는 24자리 16진수여야 합니다" };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return { value: new Raw(JSON.stringify(parsed)) };
  } catch {
    return { error: "객체는 JSON 형식으로 입력해 주세요" };
  }
}

function buildCondition(condition: Condition, field: Field, key: string): { query?: QueryObject; error?: string } {
  const { operator, value } = condition;

  if (operator === "$exists") {
    return { query: { [key]: { $exists: value !== "false" } } };
  }
  if (operator === "$type") {
    return value.trim() ? { query: { [key]: { $type: value.trim() } } } : { error: "타입 이름을 입력해 주세요" };
  }
  if (operator === "$size") {
    const size = Number(value);
    return value.trim() && Number.isInteger(size) && size >= 0
      ? { query: { [key]: { $size: size } } }
      : { error: "$size 는 0 이상의 정수여야 합니다" };
  }
  if (operator === "$regex") {
    // /패턴/옵션 형태면 옵션을 분리
    const literal = /^\/(.*)\/([imsx]*)$/.exec(value);
    if (!literal) {
      return value ? { query: { [key]: { $regex: value } } } : { error: "정규식을 입력해 주세요" };
    }
    const [, pattern, options] = literal;
    return { query: { [key]: options ? { $regex: pattern, $options: options } : { $regex: pattern } } };
  }

  if (operator === "$in" || operator === "$nin" || operator === "$all") {
    const items = value.split(",").map((item) => item.trim()).filter(Boolean);
    if (items.length === 0) {
      return { error: "쉼표로 구분한 값을 입력해 주세요" };
    }
    const parsed = items.map((item) => parseScalar(item, field.type));
    const failed = parsed.find((result) => result.error);
    if (failed) {
      return { error: failed.error };
    }
    return { query: { [key]: { [operator]: parsed.map((result) => result.value ?? null) } } };
  }

  const result = parseScalar(value, field.type);
  if (result.error || result.value === undefined) {
    return { error: result.error };
  }
  return { query: { [key]: operator === "$eq" ? result.value : { [operator]: result.value } } };
}

function isOperatorObject(value: QueryValue): value is QueryObject {
  return (
    isRecord(value) &&
    !(value instanceof Raw) &&
    Object.keys(value).every((key) => key.startsWith("$"))
  );
}

// 키가 겹치지 않으면 한 객체로 합치고, 겹치면 $and 로 유지
function mergeAnd(queries: QueryObject[]): QueryObject {
  const merged: QueryObject = {};
  for (const query of queries) {
    for (const [key, value] of Object.entries(query)) {
      if (!(key in merged)) {
        merged[key] = value;
        continue;
      }
      const current = merged[key];
      const canCombine =
        !key.startsWith("$") &&
        isOperatorObject(current) &&
        isOperatorObject(value) &&
        Object.keys(value).every((operator) => !(operator in current));
      if (!canCombine) {
        return { $and: queries };
      }
      merged[key] = { ...current, ...value };
    }
  }
  return merged;
}

function buildFilter(group: Group, fields: Field[], warnings: string[]): QueryObject {
  const queries: QueryObject[] = [];

  for (const child of group.children) {
    if (child.kind === "group") {
      const nested = buildFilter(child, fields, warnings);
      if (Object.keys(nested).length === 0) {
        continue;
      }
      if (!child.isElemMatch || !child.scope) {
        queries.push(nested);
        continue;
      }
      const prefix = group.scope ? `${group.scope}.` : "";
      queries.push({ [child.scope.slice(prefix.length)]: { $elemMatch: nested } });
      continue;
    }

    if (!child.field) {
      continue;
    }
    const field = fields.find((item) => item.path === child.field);
    if (!field) {
      warnings.push(`${child.field}: 현재 단계에 없는 필드라 제외했습니다`);
      continue;
    }
    const key = group.scope ? field.path.slice(group.scope.length + 1) : field.path;
    const result = buildCondition(child, field, key);
    if (result.query) {
      queries.push(result.query);
    } else {
      warnings.push(`${field.path} ${child.operator}: ${result.error}`);
    }
  }

  if (queries.length === 0) {
    return {};
  }
  if (group.logic === "$or" && queries.length > 1) {
    return { $or: queries };
  }
  return mergeAnd(queries);
}

function buildSort(items: SortItem[]): QueryObject {
  const sort: QueryObject = {};
  for (const item of items) {
    if (item.field) {
      sort[item.field] = item.direction;
    }
  }
  return sort;
}

function buildProjection(projection: Projection): QueryObject {
  const result: QueryObject = {};
  const flag = projection.mode === "include" ? 1 : 0;
  for (const path of projection.fields) {
    if (path !== "_id") {
      result[path] = flag;
    }
  }
  if (projection.hideId) {
    result._id = 0;
  }
  return result;
}

/* Aggregation */

function groupKeyName(path: string): string {
  return path.replaceAll(".", "_");
}

function buildGroupStage(stage: Stage, warnings: string[]): QueryObject {
  let id: QueryValue = null;
  if (stage.groupBy.length === 1) {
    id = `$${stage.groupBy[0]}`;
  } else if (stage.groupBy.length > 1) {
    id = Object.fromEntries(stage.groupBy.map((path) => [groupKeyName(path), `$${path}`]));
  }

  const result: QueryObject = { _id: id };
  for (const accumulator of stage.accumulators) {
    const name = accumulator.name.trim();
    if (!name) {
      warnings.push("$group: 결과 필드 이름이 없는 항목을 제외했습니다");
      continue;
    }
    if (name in result) {
      warnings.push(`$group ${name}: 이름이 겹쳐 뒤의 항목을 제외했습니다`);
      continue;
    }
    if (accumulator.operator === "count") {
      result[name] = { $sum: 1 };
    } else if (accumulator.field) {
      result[name] = { [accumulator.operator]: `$${accumulator.field}` };
    } else {
      warnings.push(`$group ${name}: 대상 필드를 선택해 주세요`);
    }
  }
  return result;
}

function buildStage(stage: Stage, fields: Field[], warnings: string[]): QueryObject | null {
  switch (stage.type) {
    case "$match":
      return { $match: buildFilter(stage.filter, fields, warnings) };
    case "$group":
      return { $group: buildGroupStage(stage, warnings) };
    case "$sort": {
      const sort = buildSort(stage.sort);
      return Object.keys(sort).length > 0 ? { $sort: sort } : null;
    }
    case "$project": {
      const projection = buildProjection(stage.projection);
      return Object.keys(projection).length > 0 ? { $project: projection } : null;
    }
    case "$unwind":
      if (!stage.unwindPath) {
        return null;
      }
      return {
        $unwind: stage.preserveEmpty
          ? { path: `$${stage.unwindPath}`, preserveNullAndEmptyArrays: true }
          : `$${stage.unwindPath}`,
      };
    case "$lookup": {
      const { from, localField, foreignField, as } = stage.lookup;
      if (!from || !localField || !foreignField || !as) {
        warnings.push("$lookup: 네 항목을 모두 입력해야 합니다");
        return null;
      }
      return { $lookup: { from, localField, foreignField, as } };
    }
    case "$skip":
    case "$limit": {
      const amount = Number(stage.amount);
      const minimum = stage.type === "$limit" ? 1 : 0;
      if (!stage.amount.trim() || !Number.isInteger(amount) || amount < minimum) {
        warnings.push(`${stage.type}: ${minimum} 이상의 정수를 입력해 주세요`);
        return null;
      }
      return { [stage.type]: amount };
    }
    case "$count": {
      const name = stage.countName.trim();
      return name ? { $count: name } : null;
    }
  }
}

// 다음 단계에서 고를 수 있는 필드 목록
function nextFields(stage: Stage, fields: Field[]): Field[] {
  const find = (path: string) => fields.find((field) => field.path === path);
  const isSameOrChild = (path: string, parent: string) => path === parent || path.startsWith(`${parent}.`);

  if (stage.type === "$group") {
    const result: Field[] = [];
    if (stage.groupBy.length === 1) {
      result.push({ path: "_id", type: find(stage.groupBy[0])?.type ?? "string", isArray: false });
    } else if (stage.groupBy.length > 1) {
      result.push({ path: "_id", type: "object", isArray: false });
      for (const path of stage.groupBy) {
        result.push({ path: `_id.${groupKeyName(path)}`, type: find(path)?.type ?? "string", isArray: false });
      }
    } else {
      result.push({ path: "_id", type: "null", isArray: false });
    }
    for (const accumulator of stage.accumulators) {
      const name = accumulator.name.trim();
      if (!name) {
        continue;
      }
      const isList = accumulator.operator === "$push" || accumulator.operator === "$addToSet";
      const isNumeric = accumulator.operator === "count" || accumulator.operator === "$sum" || accumulator.operator === "$avg";
      const type = isNumeric ? "number" : (find(accumulator.field)?.type ?? "string");
      result.push({ path: name, type, isArray: isList });
    }
    return result;
  }

  if (stage.type === "$project") {
    const { mode, fields: selected, hideId } = stage.projection;
    if (selected.length === 0 && !hideId) {
      return fields;
    }
    return fields.filter((field) => {
      if (isSameOrChild(field.path, "_id")) {
        return !hideId;
      }
      const isSelected = selected.some((path) => isSameOrChild(field.path, path));
      if (mode === "exclude") {
        return !isSelected;
      }
      // 포함 모드에서 선택 항목이 없으면 _id 제외만 적용
      return selected.length === 0 || isSelected || selected.some((path) => path.startsWith(`${field.path}.`));
    });
  }

  if (stage.type === "$unwind" && stage.unwindPath) {
    return fields.map((field) => ({
      ...field,
      isArray: field.path === stage.unwindPath ? false : field.isArray,
      arrayParent: field.arrayParent === stage.unwindPath ? find(stage.unwindPath)?.arrayParent : field.arrayParent,
    }));
  }

  if (stage.type === "$lookup" && stage.lookup.as) {
    const others = fields.filter((field) => !isSameOrChild(field.path, stage.lookup.as));
    return [...others, { path: stage.lookup.as, type: "object", isArray: true }];
  }

  if (stage.type === "$count" && stage.countName.trim()) {
    return [{ path: stage.countName.trim(), type: "number", isArray: false }];
  }

  return fields;
}

function collectionReference(name: string): string {
  const collection = name.trim() || DEFAULT_COLLECTION;
  return IDENTIFIER_PATTERN.test(collection) ? `db.${collection}` : `db.getCollection(${JSON.stringify(collection)})`;
}

/* 초기값 */

function newGroup(scope?: string, isElemMatch = false): Group {
  return { kind: "group", id: nextId(), logic: "$and", scope, isElemMatch, children: [] };
}

function newCondition(): Condition {
  return { kind: "condition", id: nextId(), field: "", operator: "$eq", value: "" };
}

function newSortItem(): SortItem {
  return { id: nextId(), field: "", direction: 1 };
}

function newAccumulator(): Accumulator {
  return { id: nextId(), name: "count", operator: "count", field: "" };
}

function newProjection(): Projection {
  return { mode: "include", fields: [], hideId: false };
}

function newStage(type: StageType): Stage {
  return {
    id: nextId(),
    type,
    filter: newGroup(),
    groupBy: [],
    accumulators: [newAccumulator()],
    sort: [newSortItem()],
    projection: newProjection(),
    unwindPath: "",
    preserveEmpty: false,
    lookup: { from: "", localField: "", foreignField: "", as: "" },
    amount: "10",
    countName: "total",
  };
}

/* 컴포넌트 */

function FieldSelect({
  fields,
  value,
  onChange,
  label,
}: {
  fields: Field[];
  value: string;
  onChange: (path: string) => void;
  label: string;
}) {
  return (
    <ToolSelect aria-label={label} value={value} onChange={(event) => onChange(event.target.value)} className="font-mono">
      <option value="">{label}</option>
      {fields.map((field) => (
        <option key={field.path} value={field.path}>
          {field.path}
        </option>
      ))}
    </ToolSelect>
  );
}

function ValueInput({ condition, field, onChange }: { condition: Condition; field?: Field; onChange: (value: string) => void }) {
  const isBooleanChoice =
    condition.operator === "$exists" || (field?.type === "boolean" && (condition.operator === "$eq" || condition.operator === "$ne"));

  if (isBooleanChoice) {
    return (
      <ToolSelect aria-label="값" value={condition.value} onChange={(event) => onChange(event.target.value)}>
        {condition.operator !== "$exists" && <option value="">값 선택</option>}
        <option value="true">true</option>
        <option value="false">false</option>
      </ToolSelect>
    );
  }

  const isList = condition.operator === "$in" || condition.operator === "$nin" || condition.operator === "$all";
  let placeholder = "값";
  if (isList) {
    placeholder = "값1, 값2";
  } else if (condition.operator === "$regex") {
    placeholder = "/^kim/i";
  } else if (condition.operator === "$type") {
    placeholder = "string";
  } else if (field?.type === "date") {
    placeholder = "2026-01-01T00:00:00Z";
  }

  return (
    <ToolInput
      aria-label="값"
      value={condition.value}
      onChange={(event) => onChange(event.target.value)}
      placeholder={field?.type === "null" ? "null" : placeholder}
      className="font-mono"
    />
  );
}

function FilterGroupEditor({
  group,
  fields,
  onChange,
  onRemove,
}: {
  group: Group;
  fields: Field[];
  onChange: (group: Group) => void;
  onRemove?: () => void;
}) {
  // $elemMatch 안에서는 해당 배열의 직접 하위 필드만 선택
  const scoped = fields.filter((field) => !group.scope || field.arrayParent === group.scope);
  const elemMatchTargets = scoped.filter(
    (field) => field.isArray && field.type === "object" && fields.some((child) => child.arrayParent === field.path),
  );

  const addChild = (child: FilterNode) => onChange({ ...group, children: [...group.children, child] });
  const replaceChild = (next: FilterNode) =>
    onChange({ ...group, children: group.children.map((child) => (child.id === next.id ? next : child)) });
  const removeChild = (id: number) => onChange({ ...group, children: removeById(group.children, id) });

  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-2xl border border-[color:var(--card-border)] p-3">
      <div className="flex flex-wrap items-center gap-2">
        {group.isElemMatch && <code className="text-xs font-semibold text-[var(--foreground)]">{group.scope} $elemMatch</code>}
        <div className="w-28">
          <ToolSelect
            aria-label="결합 방식"
            value={group.logic}
            onChange={(event) => onChange({ ...group, logic: event.target.value === "$or" ? "$or" : "$and" })}
          >
            <option value="$and">AND</option>
            <option value="$or">OR</option>
          </ToolSelect>
        </div>
        <ToolAddButton onClick={() => addChild(newCondition())}>+ 조건</ToolAddButton>
        <ToolAddButton onClick={() => addChild(newGroup(group.scope))}>+ 그룹</ToolAddButton>
        {elemMatchTargets.map((field) => (
          <ToolAddButton key={field.path} onClick={() => addChild(newGroup(field.path, true))}>
            + {field.path} $elemMatch
          </ToolAddButton>
        ))}
        {onRemove && <ToolRemoveButton onClick={onRemove}>삭제</ToolRemoveButton>}
      </div>

      {group.children.map((child) => {
        if (child.kind === "group") {
          return (
            <FilterGroupEditor
              key={child.id}
              group={child}
              fields={fields}
              onChange={replaceChild}
              onRemove={() => removeChild(child.id)}
            />
          );
        }

        const field = fields.find((item) => item.path === child.field);
        const operators = field ? operatorsFor(field) : BASE_OPERATORS;
        return (
          <div key={child.id} className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1.3fr)_7rem_minmax(0,1fr)_auto]">
            <FieldSelect
              label="필드"
              fields={scoped}
              value={child.field}
              onChange={(path) => replaceChild({ ...child, field: path, operator: "$eq", value: "" })}
            />
            <ToolSelect
              aria-label="연산자"
              value={child.operator}
              onChange={(event) =>
                replaceChild({ ...child, operator: pick(OPERATORS, event.target.value, "$eq"), value: "" })
              }
              className="font-mono"
            >
              {operators.map((operator) => (
                <option key={operator} value={operator}>
                  {operator}
                </option>
              ))}
            </ToolSelect>
            <ValueInput condition={child} field={field} onChange={(value) => replaceChild({ ...child, value })} />
            <ToolRemoveButton onClick={() => removeChild(child.id)}>삭제</ToolRemoveButton>
          </div>
        );
      })}
    </div>
  );
}

function FieldChips({ fields, selected, onChange }: { fields: Field[]; selected: string[]; onChange: (paths: string[]) => void }) {
  if (fields.length === 0) {
    return <p className="text-xs text-[var(--muted)]">선택할 필드가 없습니다.</p>;
  }

  const toggle = (path: string) => {
    if (selected.includes(path)) {
      onChange(selected.filter((item) => item !== path));
      return;
    }
    // 부모와 자식을 함께 지정하면 path collision 이 나므로 한쪽만 남김
    const others = selected.filter((item) => !item.startsWith(`${path}.`) && !path.startsWith(`${item}.`));
    onChange([...others, path]);
  };

  return (
    <div className="flex flex-wrap gap-2">
      {fields.map((field) => {
        const isSelected = selected.includes(field.path);
        return (
          <button
            key={field.path}
            type="button"
            aria-pressed={isSelected}
            onClick={() => toggle(field.path)}
            className={`max-w-full cursor-pointer break-all rounded-lg border px-2 py-1 font-mono text-xs text-[var(--foreground)] ${
              isSelected
                ? "border-[color:var(--utc-to-local-output-border)] bg-[var(--utc-to-local-output-bg)] font-semibold"
                : "border-[color:var(--card-border)] bg-[var(--surface-muted)]"
            }`}
          >
            {isSelected ? "✓ " : ""}
            {field.path}
          </button>
        );
      })}
    </div>
  );
}

function ProjectionEditor({
  projection,
  fields,
  onChange,
}: {
  projection: Projection;
  fields: Field[];
  onChange: (projection: Projection) => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <div className="w-36">
          <ToolSelect
            aria-label="Projection 방식"
            value={projection.mode}
            onChange={(event) => onChange({ ...projection, mode: event.target.value === "exclude" ? "exclude" : "include" })}
          >
            <option value="include">포함 (1)</option>
            <option value="exclude">제외 (0)</option>
          </ToolSelect>
        </div>
        <label className="flex items-center gap-2 text-xs text-[var(--foreground)]">
          <input
            type="checkbox"
            checked={projection.hideId}
            onChange={(event) => onChange({ ...projection, hideId: event.target.checked })}
          />
          _id 제외
        </label>
      </div>
      <FieldChips
        fields={fields.filter((field) => field.path !== "_id")}
        selected={projection.fields}
        onChange={(paths) => onChange({ ...projection, fields: paths })}
      />
    </div>
  );
}

function SortEditor({ items, fields, onChange }: { items: SortItem[]; fields: Field[]; onChange: (items: SortItem[]) => void }) {
  return (
    <div className="flex flex-col gap-2">
      {items.map((item) => (
        <div key={item.id} className="grid grid-cols-[minmax(0,1fr)_7rem_auto] gap-2">
          <FieldSelect
            label="필드"
            fields={fields}
            value={item.field}
            onChange={(field) => onChange(updateById(items, item.id, { field }))}
          />
          <ToolSelect
            aria-label="정렬 방향"
            value={String(item.direction)}
            onChange={(event) => onChange(updateById(items, item.id, { direction: event.target.value === "-1" ? -1 : 1 }))}
          >
            <option value="1">오름차순</option>
            <option value="-1">내림차순</option>
          </ToolSelect>
          <ToolRemoveButton onClick={() => onChange(removeById(items, item.id))}>삭제</ToolRemoveButton>
        </div>
      ))}
      <ToolAddButton className="self-start" onClick={() => onChange([...items, newSortItem()])}>
        + 정렬 추가
      </ToolAddButton>
    </div>
  );
}

function StageBody({ stage, fields, onChange }: { stage: Stage; fields: Field[]; onChange: (patch: Partial<Stage>) => void }): ReactNode {
  switch (stage.type) {
    case "$match":
      return <FilterGroupEditor group={stage.filter} fields={fields} onChange={(filter) => onChange({ filter })} />;
    case "$group":
      return (
        <div className="flex flex-col gap-3">
          <ToolLabel>그룹 기준 (선택하지 않으면 전체)</ToolLabel>
          <FieldChips fields={fields} selected={stage.groupBy} onChange={(groupBy) => onChange({ groupBy })} />
          <ToolLabel>Accumulators</ToolLabel>
          {stage.accumulators.map((item) => (
            <div key={item.id} className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_8rem_minmax(0,1fr)_auto]">
              <ToolInput
                aria-label="결과 필드 이름"
                value={item.name}
                onChange={(event) => onChange({ accumulators: updateById(stage.accumulators, item.id, { name: event.target.value }) })}
                placeholder="결과 필드 이름"
                className="font-mono"
              />
              <ToolSelect
                aria-label="Accumulator"
                value={item.operator}
                onChange={(event) =>
                  onChange({
                    accumulators: updateById(stage.accumulators, item.id, {
                      operator: pick(ACCUMULATORS, event.target.value, "count"),
                    }),
                  })
                }
                className="font-mono"
              >
                {ACCUMULATORS.map((operator) => (
                  <option key={operator} value={operator}>
                    {operator}
                  </option>
                ))}
              </ToolSelect>
              {item.operator === "count" ? (
                <span className="self-center font-mono text-xs text-[var(--muted)]">$sum: 1</span>
              ) : (
                <FieldSelect
                  label="대상 필드"
                  fields={fields}
                  value={item.field}
                  onChange={(field) => onChange({ accumulators: updateById(stage.accumulators, item.id, { field }) })}
                />
              )}
              <ToolRemoveButton onClick={() => onChange({ accumulators: removeById(stage.accumulators, item.id) })}>
                삭제
              </ToolRemoveButton>
            </div>
          ))}
          <ToolAddButton
            className="self-start"
            onClick={() => onChange({ accumulators: [...stage.accumulators, newAccumulator()] })}
          >
            + Accumulator
          </ToolAddButton>
        </div>
      );
    case "$sort":
      return <SortEditor items={stage.sort} fields={fields} onChange={(sort) => onChange({ sort })} />;
    case "$project":
      return (
        <ProjectionEditor projection={stage.projection} fields={fields} onChange={(projection) => onChange({ projection })} />
      );
    case "$unwind":
      return (
        <div className="flex flex-col gap-2">
          <FieldSelect
            label="배열 필드"
            fields={fields.filter((field) => field.isArray)}
            value={stage.unwindPath}
            onChange={(unwindPath) => onChange({ unwindPath })}
          />
          <label className="flex items-center gap-2 text-xs text-[var(--foreground)]">
            <input
              type="checkbox"
              checked={stage.preserveEmpty}
              onChange={(event) => onChange({ preserveEmpty: event.target.checked })}
            />
            preserveNullAndEmptyArrays
          </label>
        </div>
      );
    case "$lookup":
      return (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <ToolInput
            aria-label="from"
            value={stage.lookup.from}
            onChange={(event) => onChange({ lookup: { ...stage.lookup, from: event.target.value } })}
            placeholder="from (대상 컬렉션)"
            className="font-mono"
          />
          <FieldSelect
            label="localField"
            fields={fields}
            value={stage.lookup.localField}
            onChange={(localField) => onChange({ lookup: { ...stage.lookup, localField } })}
          />
          <ToolInput
            aria-label="foreignField"
            value={stage.lookup.foreignField}
            onChange={(event) => onChange({ lookup: { ...stage.lookup, foreignField: event.target.value } })}
            placeholder="foreignField"
            className="font-mono"
          />
          <ToolInput
            aria-label="as"
            value={stage.lookup.as}
            onChange={(event) => onChange({ lookup: { ...stage.lookup, as: event.target.value } })}
            placeholder="as (결과 필드)"
            className="font-mono"
          />
        </div>
      );
    case "$skip":
    case "$limit":
      return (
        <ToolInput
          aria-label={stage.type}
          type="number"
          min={0}
          value={stage.amount}
          onChange={(event) => onChange({ amount: event.target.value })}
        />
      );
    case "$count":
      return (
        <ToolInput
          aria-label="count 결과 필드 이름"
          value={stage.countName}
          onChange={(event) => onChange({ countName: event.target.value })}
          placeholder="total"
          className="font-mono"
        />
      );
  }
}

export default function MongodbQueryBuilder({ tool }: { tool: ToolItem }) {
  const [template, setTemplate] = useState(SAMPLE_TEMPLATE);
  const [typeOverrides, setTypeOverrides] = useState<Record<string, FieldType>>({});
  const [collection, setCollection] = useState(DEFAULT_COLLECTION);
  const [mode, setMode] = useState<"find" | "aggregate">("find");
  const [filter, setFilter] = useState<Group>(() => newGroup());
  const [projection, setProjection] = useState<Projection>(newProjection);
  const [sort, setSort] = useState<SortItem[]>([]);
  const [skip, setSkip] = useState("");
  const [limit, setLimit] = useState("");
  const [stages, setStages] = useState<Stage[]>(() => [newStage("$match")]);
  const [nextStageType, setNextStageType] = useState<StageType>("$group");
  const { copy, isCopied } = useCopyToClipboard();

  const parsed = useMemo(() => parseTemplate(template), [template]);
  const fields = useMemo(
    () => parsed.fields.map((field) => ({ ...field, type: typeOverrides[field.path] ?? field.type })),
    [parsed.fields, typeOverrides],
  );

  // stageFields[i] 는 i 번째 단계가 입력으로 받는 필드
  const stageFields = useMemo(() => {
    const result: Field[][] = [fields];
    for (const stage of stages) {
      result.push(nextFields(stage, result[result.length - 1]));
    }
    return result;
  }, [fields, stages]);

  const { query, warnings } = useMemo(() => {
    const messages: string[] = [];
    const target = collectionReference(collection);

    if (mode === "aggregate") {
      const pipeline: QueryValue[] = [];
      stages.forEach((stage, index) => {
        const built = buildStage(stage, stageFields[index], messages);
        if (built) {
          pipeline.push(built);
        }
      });
      return { query: `${target}.aggregate(${formatValue(pipeline)})`, warnings: messages };
    }

    const filterQuery = buildFilter(filter, fields, messages);
    const projectionQuery = buildProjection(projection);
    const hasProjection = Object.keys(projectionQuery).length > 0;
    const findArguments = [formatValue(filterQuery)];
    if (hasProjection) {
      findArguments.push(formatValue(projectionQuery));
    }

    let result = `${target}.find(${findArguments.join(", ")})`;
    const sortQuery = buildSort(sort);
    if (Object.keys(sortQuery).length > 0) {
      result += `\n${INDENT}.sort(${formatValue(sortQuery)})`;
    }
    for (const [name, text] of [["skip", skip], ["limit", limit]]) {
      if (!text.trim()) {
        continue;
      }
      const amount = Number(text);
      if (Number.isInteger(amount) && amount >= 0) {
        result += `\n${INDENT}.${name}(${amount})`;
      } else {
        messages.push(`${name}: 0 이상의 정수를 입력해 주세요`);
      }
    }
    return { query: result, warnings: messages };
  }, [collection, mode, stages, stageFields, filter, fields, projection, sort, skip, limit]);

  const moveStage = (index: number, offset: number) => {
    setStages((previous) => {
      const next = [...previous];
      const [moved] = next.splice(index, 1);
      next.splice(index + offset, 0, moved);
      return next;
    });
  };

  const reset = () => {
    setFilter(newGroup());
    setProjection(newProjection());
    setSort([]);
    setSkip("");
    setLimit("");
    setStages([newStage("$match")]);
    setTypeOverrides({});
  };

  const modeClass = (isActive: boolean) =>
    `cursor-pointer rounded-xl border px-4 py-1.5 text-xs font-semibold text-[var(--foreground)] ${
      isActive
        ? "border-[color:var(--utc-to-local-output-border)] bg-[var(--utc-to-local-output-bg)]"
        : "border-[color:var(--card-border)] bg-[var(--surface-muted)]"
    }`;

  return (
    <ToolPage>
      <ToolHeader title={tool.title} description={tool.desc} />

      <ToolInfoPanel
        icon="M"
        title="MongoDB Query Builder"
        description="JSON 문서 예시를 붙여 넣으면 필드 목록을 만들고, 선택한 조건으로 find 또는 aggregate 쿼리를 생성합니다. 모든 처리는 브라우저에서만 이루어집니다."
        chips={["Filter", "Projection", "Sort", "Aggregation"]}
      >
        <ol className="mt-1 list-decimal pl-4 text-xs leading-relaxed text-[var(--muted)]">
          <li>Document Template 에 내 컬렉션의 문서를 붙여 넣습니다. JSON 과 mongosh 출력 모두 됩니다.</li>
          <li>Find 또는 Aggregation 을 고르고 조건이나 단계를 추가합니다.</li>
          <li>컬렉션 이름을 바꾼 뒤 Copy 를 눌러 mongosh 에서 실행합니다.</li>
        </ol>
      </ToolInfoPanel>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-5">
          <ToolCard>
            <ToolBadge>Document Template</ToolBadge>
            <ToolTextarea
              aria-label="문서 템플릿"
              value={template}
              onChange={(event) => setTemplate(event.target.value)}
              placeholder='{"name": "kim", "age": 29}'
              className="min-h-[220px]"
              spellCheck={false}
            />
            {parsed.error && (
              <p role="alert" className="text-xs text-red-600 dark:text-red-400">
                {parsed.error}
              </p>
            )}
            {fields.length > 0 && (
              <details>
                <summary className="cursor-pointer text-xs font-semibold text-[var(--foreground)]">
                  필드 {fields.length}개, 타입 확인
                </summary>
                <ul className="mt-2 flex max-h-72 flex-col gap-1 overflow-y-auto">
                  {fields.map((field) => (
                    <li key={field.path} className="grid grid-cols-[minmax(0,1fr)_8rem] items-center gap-2">
                      <span
                        className="break-all font-mono text-xs text-[var(--foreground)]"
                        style={{ paddingLeft: `${field.path.split(".").length - 1}rem` }}
                      >
                        {field.path}
                        {field.isArray ? " []" : ""}
                      </span>
                      <ToolSelect
                        aria-label={`${field.path} 타입`}
                        value={field.type}
                        onChange={(event) => {
                          const type = pick(FIELD_TYPES, event.target.value, "string");
                          setTypeOverrides((previous) => ({ ...previous, [field.path]: type }));
                        }}
                      >
                        {FIELD_TYPES.map((type) => (
                          <option key={type} value={type}>
                            {type}
                          </option>
                        ))}
                      </ToolSelect>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </ToolCard>

          <div className="flex flex-wrap items-center gap-2">
            <button type="button" aria-pressed={mode === "find"} className={modeClass(mode === "find")} onClick={() => setMode("find")}>
              Find
            </button>
            <button
              type="button"
              aria-pressed={mode === "aggregate"}
              className={modeClass(mode === "aggregate")}
              onClick={() => setMode("aggregate")}
            >
              Aggregation
            </button>
            <ToolActionButton type="button" tone="orange" onClick={reset} className="ml-auto">
              조건 초기화
            </ToolActionButton>
          </div>

          {mode === "find" ? (
            <>
              <ToolCard>
                <ToolBadge>Filter</ToolBadge>
                <FilterGroupEditor group={filter} fields={fields} onChange={setFilter} />
              </ToolCard>
              <ToolCard>
                <ToolBadge>Projection</ToolBadge>
                <ProjectionEditor projection={projection} fields={fields} onChange={setProjection} />
              </ToolCard>
              <ToolCard>
                <ToolBadge>Sort / Skip / Limit</ToolBadge>
                <SortEditor items={sort} fields={fields} onChange={setSort} />
                <div className="grid grid-cols-2 gap-2">
                  <ToolInput
                    aria-label="skip"
                    type="number"
                    min={0}
                    value={skip}
                    onChange={(event) => setSkip(event.target.value)}
                    placeholder="skip"
                  />
                  <ToolInput
                    aria-label="limit"
                    type="number"
                    min={0}
                    value={limit}
                    onChange={(event) => setLimit(event.target.value)}
                    placeholder="limit"
                  />
                </div>
              </ToolCard>
            </>
          ) : (
            <>
              {stages.map((stage, index) => (
                <ToolCard key={stage.id}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <ToolBadge>
                      {index + 1}. {stage.type}
                    </ToolBadge>
                    <div className="flex items-center gap-2">
                      <ToolActionButton type="button" aria-label="위로" disabled={index === 0} onClick={() => moveStage(index, -1)}>
                        ↑
                      </ToolActionButton>
                      <ToolActionButton
                        type="button"
                        aria-label="아래로"
                        disabled={index === stages.length - 1}
                        onClick={() => moveStage(index, 1)}
                      >
                        ↓
                      </ToolActionButton>
                      <ToolRemoveButton onClick={() => setStages((previous) => removeById(previous, stage.id))}>
                        삭제
                      </ToolRemoveButton>
                    </div>
                  </div>
                  <StageBody
                    stage={stage}
                    fields={stageFields[index]}
                    onChange={(patch) => setStages((previous) => updateById(previous, stage.id, patch))}
                  />
                </ToolCard>
              ))}
              <div className="flex items-center gap-2">
                <div className="w-40">
                  <ToolSelect
                    aria-label="추가할 단계"
                    value={nextStageType}
                    onChange={(event) => setNextStageType(pick(STAGE_TYPES, event.target.value, "$match"))}
                    className="font-mono"
                  >
                    {STAGE_TYPES.map((type) => (
                      <option key={type} value={type}>
                        {type}
                      </option>
                    ))}
                  </ToolSelect>
                </div>
                <ToolAddButton onClick={() => setStages((previous) => [...previous, newStage(nextStageType)])}>
                  + 단계 추가
                </ToolAddButton>
              </div>
            </>
          )}
        </div>

        <div className="flex min-w-0 flex-col gap-5">
          <ToolCard className="xl:sticky xl:top-6">
            <div className="flex items-center justify-between">
              <ToolBadge>mongosh Query</ToolBadge>
              <ToolActionButton type="button" tone="teal" onClick={() => copy(query)}>
                {isCopied() ? "Copied!" : "Copy"}
              </ToolActionButton>
            </div>
            <ToolInput
              aria-label="컬렉션 이름"
              value={collection}
              onChange={(event) => setCollection(event.target.value)}
              placeholder="collection"
              className="font-mono"
            />
            <ToolCodeOutput className="min-h-[200px]">{query}</ToolCodeOutput>
            {warnings.length > 0 && (
              <ul role="status" className="flex flex-col gap-1 text-xs text-amber-700 dark:text-amber-400">
                {warnings.map((warning, index) => (
                  <li key={index}>{warning}</li>
                ))}
              </ul>
            )}
          </ToolCard>
        </div>
      </div>
    </ToolPage>
  );
}
