"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ExcalidrawElementSkeleton } from "@excalidraw/excalidraw/data/transform";
import {
  ToolActionButton,
  ToolBadge,
  ToolCard,
  ToolCodeOutput,
  ToolHeader,
  ToolInfoPanel,
  ToolPage,
  ToolTextarea,
} from "@/components/tool-ui";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";

import type { ToolItem } from "@/lib/tools";

const ExcalidrawEditor = dynamic(() => import("@/components/excalidraw-editor"), {
  ssr: false,
  loading: () => <p className="p-3 text-xs text-neutral-500">Excalidraw 를 불러오는 중</p>,
});

/* 타입 */

interface Column {
  name: string;
  type: string;
  isNullable: boolean;
  isPrimary: boolean;
  isUnique: boolean;
  comment: string;
}

interface ForeignKey {
  columns: string[];
  refTable: string;
  refColumns: string[];
  isInferred: boolean;
}

interface UniqueKey {
  name: string;
  columns: string[];
}

interface Table {
  // 화면에 쓰는 이름. 다른 스키마와 겹치면 schema.table
  name: string;
  baseName: string;
  schema: string;
  columns: Column[];
  primaryKey: string[];
  uniqueKeys: UniqueKey[];
  foreignKeys: ForeignKey[];
  comment: string;
}

interface Schema {
  tables: Table[];
  warnings: string[];
}

interface Token {
  kind: "word" | "name" | "string" | "symbol";
  text: string;
}

interface Relation {
  child: Table;
  parent: Table;
  key: ForeignKey;
  isOptional: boolean;
  isOneToOne: boolean;
  isIdentifying: boolean;
}

interface Diagram {
  svg: string;
  width: number;
  height: number;
}

/* 상수 */

const SAMPLE_SQL = `CREATE TABLE users (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  email VARCHAR(255) NOT NULL UNIQUE COMMENT '로그인 ID',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) COMMENT='회원';

CREATE TABLE orders (
  id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  total DECIMAL(10,2) NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES users (id)
);

CREATE TABLE order_items (
  order_id BIGINT NOT NULL,
  line_no INT NOT NULL,
  product_name VARCHAR(100),
  PRIMARY KEY (order_id, line_no)
);

ALTER TABLE order_items
  ADD CONSTRAINT fk_items_order FOREIGN KEY (order_id) REFERENCES orders (id);`;

// 주석과 공백, 문자열, 따옴표 식별자, 단어, 기호 순서
const TOKEN_PATTERN =
  /(\s+|--[^\n]*|#[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|('(?:\\[\s\S]|''|[^'\\])*'?)|(`(?:``|[^`])*`?|"(?:""|[^"])*"?)|([\p{L}\p{M}\p{N}_$]+)|([\s\S])/uy;

const CONSTRAINT_SKIP_WORDS = ["KEY", "INDEX", "FULLTEXT", "SPATIAL", "CHECK"];
const RENDER_DELAY_MS = 300;
const PNG_SCALE = 2;
const PNG_MAX_SIDE = 12000;
const MIN_TABLE_WIDTH = 260;
// draw.io 기본 글꼴의 대략적인 글자 폭
const NARROW_CHAR_WIDTH = 7.5;
const WIDE_CHAR_WIDTH = 13;
const TEXT_PADDING = 32;
const ZOOM_STEP = 1.25;
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 4;
const DRAWIO_ORIGIN = "https://embed.diagrams.net";
const DRAWIO_EMBED_URL = `${DRAWIO_ORIGIN}/?embed=1&proto=json&spin=1&noSaveBtn=1&noExitBtn=1&saveAndExit=0`;
const SKETCH_HEADER_HEIGHT = 36;
const SKETCH_ROW_HEIGHT = 32;
// 글자 크기가 draw.io 보다 큼
const SKETCH_WIDTH_SCALE = 1.35;
const SKETCH_LOOP_OFFSET = 48;
// Helvetica, 내려받지 않는 글꼴이라 글자 폭을 바로 정확히 잼
const SKETCH_FONT_FAMILY = 2;

const PREVIEW_TABS = [
  { id: "mermaid", label: "Mermaid" },
  { id: "drawio", label: "draw.io 편집" },
  { id: "excalidraw", label: "Excalidraw 편집" },
] as const;
type PreviewTab = (typeof PREVIEW_TABS)[number]["id"];
const HEADER_HEIGHT = 30;
const ROW_HEIGHT = 26;
const COLUMN_GAP = 120;
const ROW_GAP = 40;
const TABLES_PER_COLUMN = 5;

/* SQL 파싱 */

function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  const pattern = new RegExp(TOKEN_PATTERN);
  let match = pattern.exec(sql);
  while (match) {
    const [, , text, name, word, symbol] = match;
    if (text !== undefined) {
      tokens.push({ kind: "string", text: text.slice(1, -1).replace(/''/g, "'").replace(/\\([\s\S])/g, "$1") });
    } else if (name !== undefined) {
      tokens.push({ kind: "name", text: name.slice(1, -1) });
    } else if (word !== undefined) {
      tokens.push({ kind: "word", text: word });
    } else if (symbol !== undefined) {
      tokens.push({ kind: "symbol", text: symbol });
    }
    match = pattern.exec(sql);
  }
  return tokens;
}

function isWord(token: Token | undefined, ...words: string[]): boolean {
  return token?.kind === "word" && words.includes(token.text.toUpperCase());
}

function isSymbol(token: Token | undefined, symbol: string): boolean {
  return token?.kind === "symbol" && token.text === symbol;
}

// 괄호 밖의 구분자에서 나눔
function splitTopLevel(tokens: Token[], separator: string): Token[][] {
  const parts: Token[][] = [[]];
  let depth = 0;
  for (const token of tokens) {
    if (isSymbol(token, "(")) {
      depth += 1;
    } else if (isSymbol(token, ")")) {
      depth -= 1;
    }
    if (depth === 0 && isSymbol(token, separator)) {
      parts.push([]);
    } else {
      parts[parts.length - 1].push(token);
    }
  }
  return parts.filter((part) => part.length > 0);
}

// start 위치의 여는 괄호와 짝이 맞는 괄호 안쪽
function readGroup(tokens: Token[], start: number): { inner: Token[]; end: number } | null {
  if (!isSymbol(tokens[start], "(")) {
    return null;
  }
  let depth = 0;
  for (let index = start; index < tokens.length; index += 1) {
    if (isSymbol(tokens[index], "(")) {
      depth += 1;
    } else if (isSymbol(tokens[index], ")")) {
      depth -= 1;
      if (depth === 0) {
        return { inner: tokens.slice(start + 1, index), end: index + 1 };
      }
    }
  }
  return null;
}

function readName(tokens: Token[], start: number): { schema: string; name: string; end: number } {
  let index = start;
  while (isSymbol(tokens[index + 1], ".")) {
    index += 2;
  }
  const schema = index > start ? (tokens[index - 2]?.text ?? "") : "";
  return { schema, name: tokens[index]?.text ?? "", end: index + 1 };
}

function readColumnList(tokens: Token[], start: number): { columns: string[]; end: number } {
  let index = start;
  while (index < tokens.length && !isSymbol(tokens[index], "(")) {
    index += 1;
  }
  const group = readGroup(tokens, index);
  if (!group) {
    return { columns: [], end: tokens.length };
  }
  return { columns: splitTopLevel(group.inner, ",").map((part) => part[0].text), end: group.end };
}

function readReference(tokens: Token[], start: number): { refTable: string; refColumns: string[] } {
  const target = readName(tokens, start);
  const refTable = target.schema ? `${target.schema}.${target.name}` : target.name;
  return { refTable, refColumns: readColumnList(tokens, target.end).columns };
}

function readConstraint(table: Table, tokens: Token[]): boolean {
  let index = 0;
  if (isWord(tokens[index], "CONSTRAINT")) {
    index += isWord(tokens[index + 1], "PRIMARY", "UNIQUE", "FOREIGN", "CHECK") ? 1 : 2;
  }

  if (isWord(tokens[index], "PRIMARY")) {
    table.primaryKey = readColumnList(tokens, index).columns;
    return true;
  }
  if (isWord(tokens[index], "UNIQUE")) {
    const { columns } = readColumnList(tokens, index);
    let nameIndex = index + 1;
    if (isWord(tokens[nameIndex], "KEY", "INDEX")) {
      nameIndex += 1;
    }
    // 이름이 없으면 CONSTRAINT 이름, 그것도 없으면 MySQL 처럼 첫 컬럼 이름
    const constraintName = index >= 2 ? tokens[1]?.text : undefined;
    const indexName = isSymbol(tokens[nameIndex], "(") ? undefined : tokens[nameIndex]?.text;
    table.uniqueKeys.push({ name: indexName ?? constraintName ?? columns[0] ?? "", columns });
    return true;
  }
  if (isWord(tokens[index], "FOREIGN")) {
    const local = readColumnList(tokens, index);
    if (isWord(tokens[local.end], "REFERENCES")) {
      table.foreignKeys.push({ columns: local.columns, ...readReference(tokens, local.end + 1), isInferred: false });
    }
    return true;
  }
  return isWord(tokens[index], ...CONSTRAINT_SKIP_WORDS);
}

// 같은 이름의 컬럼이 있으면 그 자리를 교체
function readColumn(table: Table, tokens: Token[], replacedName?: string) {
  const [nameToken, typeToken] = tokens;
  if (!nameToken || !typeToken) {
    return;
  }

  let type = typeToken.text.toLowerCase();
  let index = 2;
  if (isWord(tokens[index], "PRECISION", "VARYING")) {
    index += 1;
  }
  const size = readGroup(tokens, index);
  if (size) {
    // enum 목록은 다이어그램에 넣기에 길어서 생략
    if (type !== "enum" && type !== "set") {
      type = `${type}(${size.inner.map((token) => token.text).join("")})`;
    }
    index = size.end;
  }

  const column: Column = { name: nameToken.text, type, isNullable: true, isPrimary: false, isUnique: false, comment: "" };
  for (; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (isWord(token, "NOT") && isWord(tokens[index + 1], "NULL")) {
      column.isNullable = false;
    } else if (isWord(token, "PRIMARY", "KEY")) {
      // 컬럼 정의의 KEY 는 PRIMARY KEY 와 같은 뜻
      table.primaryKey = [column.name];
      index += isWord(token, "PRIMARY") && isWord(tokens[index + 1], "KEY") ? 1 : 0;
    } else if (isWord(token, "UNIQUE")) {
      table.uniqueKeys.push({ name: column.name, columns: [column.name] });
      index += isWord(tokens[index + 1], "KEY") ? 1 : 0;
    } else if (isWord(token, "COMMENT")) {
      column.comment = tokens[index + 1]?.text ?? "";
    } else if (isWord(token, "REFERENCES")) {
      table.foreignKeys.push({ columns: [column.name], ...readReference(tokens, index + 1), isInferred: false });
    } else if (isSymbol(token, "(")) {
      // DEFAULT, CHECK 안의 단어는 무시
      index = (readGroup(tokens, index)?.end ?? tokens.length) - 1;
    }
  }
  const position = table.columns.findIndex(
    (item) => item.name.toLowerCase() === (replacedName ?? column.name).toLowerCase(),
  );
  if (position >= 0) {
    table.columns[position] = column;
  } else {
    table.columns.push(column);
  }
}

function readCreateTable(tokens: Token[], currentSchema: string, warnings: string[]): Table | null {
  let index = 1;
  while (index < tokens.length && !isWord(tokens[index], "TABLE")) {
    index += 1;
  }
  index += 1;
  if (isWord(tokens[index], "IF")) {
    index += 3;
  }

  const target = readName(tokens, index);
  const body = readGroup(tokens, target.end);
  if (!body) {
    warnings.push(`${target.name}: 컬럼 정의가 없거나 괄호가 닫히지 않아 제외했습니다`);
    return null;
  }

  const table: Table = {
    name: target.name,
    baseName: target.name,
    schema: target.schema || currentSchema,
    columns: [],
    primaryKey: [],
    uniqueKeys: [],
    foreignKeys: [],
    comment: "",
  };
  for (const part of splitTopLevel(body.inner, ",")) {
    // 따옴표로 감싼 이름은 예약어여도 컬럼
    if (part[0].kind === "name" || !readConstraint(table, part)) {
      readColumn(table, part);
    }
  }

  const options = tokens.slice(body.end);
  const commentIndex = options.findIndex((token) => isWord(token, "COMMENT"));
  if (commentIndex >= 0) {
    const offset = isSymbol(options[commentIndex + 1], "=") ? 2 : 1;
    table.comment = options[commentIndex + offset]?.text ?? "";
  }
  return table;
}

function findByName<T extends { name: string }>(items: T[], name: string): T | undefined {
  return items.find((item) => item.name.toLowerCase() === name.toLowerCase());
}

// 스키마를 안 적은 이름은 같은 스키마를 먼저 찾고, 하나뿐일 때만 다른 스키마를 사용
function resolveTable(tables: Table[], reference: string, currentSchema: string): Table | undefined {
  const [name, schema] = reference.toLowerCase().split(".").reverse();
  const sameName = tables.filter((table) => table.baseName.toLowerCase() === name);
  const wanted = (schema ?? currentSchema).toLowerCase();
  const exact = sameName.find((table) => table.schema.toLowerCase() === wanted);
  if (exact) {
    return exact;
  }
  const fallback = schema ? sameName.filter((table) => !table.schema) : sameName;
  return fallback.length === 1 ? fallback[0] : undefined;
}

function isSameName(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function dropColumn(table: Table, name: string) {
  const isOther = (column: string) => !isSameName(column, name);
  table.columns = table.columns.filter((column) => isOther(column.name));
  table.primaryKey = table.primaryKey.filter(isOther);
  table.uniqueKeys = table.uniqueKeys.filter((key) => key.columns.every(isOther));
  table.foreignKeys = table.foreignKeys.filter((key) => key.columns.every(isOther));
}

// 이 테이블의 키와 다른 테이블의 참조 컬럼까지 새 이름으로 변경
function renameColumnInKeys(tables: Table[], table: Table, from: string, to: string) {
  const rename = (names: string[]) => names.map((name) => (isSameName(name, from) ? to : name));
  table.primaryKey = rename(table.primaryKey);
  table.uniqueKeys = table.uniqueKeys.map((key) => ({ ...key, columns: rename(key.columns) }));
  table.foreignKeys = table.foreignKeys.map((key) => ({ ...key, columns: rename(key.columns) }));
  for (const other of tables) {
    other.foreignKeys = other.foreignKeys.map((key) =>
      resolveTable(tables, key.refTable, other.schema) === table ? { ...key, refColumns: rename(key.refColumns) } : key,
    );
  }
}

function applyAlterAction(tables: Table[], table: Table, action: Token[], warnings: string[]) {
  const verb = action[0].text.toUpperCase();
  let rest = action.slice(1);
  const hasColumnWord = isWord(rest[0], "COLUMN");
  if (hasColumnWord) {
    rest = rest.slice(1);
  }
  if (isWord(rest[0], "IF")) {
    rest = rest.slice(isWord(rest[1], "NOT") ? 3 : 2);
  }
  // 파티션 변경은 컬럼과 무관
  if (rest.length === 0 || (!hasColumnWord && isWord(rest[0], "PARTITION"))) {
    return;
  }

  if (verb === "ADD") {
    // ADD (a INT, b INT) 형태
    const group = readGroup(rest, 0);
    for (const part of group ? splitTopLevel(group.inner, ",") : [rest]) {
      if (hasColumnWord || part[0].kind === "name" || !readConstraint(table, part)) {
        readColumn(table, part);
      }
    }
  } else if (verb === "MODIFY") {
    readColumn(table, rest);
  } else if (verb === "CHANGE") {
    const [from, to] = rest;
    readColumn(table, rest.slice(1), from.text);
    if (to) {
      renameColumnInKeys(tables, table, from.text, to.text);
    }
  } else if (!hasColumnWord && isWord(rest[0], "KEY", "INDEX")) {
    table.uniqueKeys = table.uniqueKeys.filter((key) => !isSameName(key.name, rest[1]?.text ?? ""));
  } else if (!hasColumnWord && isWord(rest[0], "PRIMARY", "FOREIGN", "CONSTRAINT", "CHECK")) {
    if (!isWord(rest[0], "CHECK")) {
      warnings.push(`${table.baseName}: DROP ${rest[0].text.toUpperCase()} 은 반영하지 않았습니다`);
    }
  } else {
    dropColumn(table, rest[0].text);
  }
}

// 대상 테이블이 아직 없으면 false
function applyAlterTable(tables: Table[], tokens: Token[], currentSchema: string, warnings: string[]): boolean {
  let index = 2;
  while (isWord(tokens[index], "IF", "EXISTS", "ONLY")) {
    index += 1;
  }
  const target = readName(tokens, index);
  const reference = target.schema ? `${target.schema}.${target.name}` : target.name;
  const table = resolveTable(tables, reference, currentSchema);
  const parts = splitTopLevel(tokens.slice(target.end), ",");
  const actions = parts.filter((part) => isWord(part[0], "ADD", "DROP", "MODIFY", "CHANGE"));
  if (!table) {
    return actions.length === 0;
  }
  if (parts.some((part) => isWord(part[0], "RENAME"))) {
    warnings.push(`ALTER TABLE ${reference}: RENAME 은 반영하지 않았습니다`);
  }
  for (const action of actions) {
    applyAlterAction(tables, table, action, warnings);
  }
  return true;
}

function tableReference(target: { schema: string; name: string }): string {
  return target.schema ? `${target.schema}.${target.name}` : target.name;
}

// CREATE UNIQUE INDEX name ON table (cols)
function applyCreateIndex(tables: Table[], tokens: Token[], currentSchema: string): boolean {
  const onIndex = tokens.findIndex((token) => isWord(token, "ON"));
  const target = readName(tokens, onIndex + 1);
  const table = resolveTable(tables, tableReference(target), currentSchema);
  if (!table) {
    return false;
  }
  table.uniqueKeys.push({ name: tokens[3]?.text ?? "", columns: readColumnList(tokens, target.end).columns });
  return true;
}

function dropTables(tables: Table[], tokens: Token[], currentSchema: string) {
  const start = isWord(tokens[2], "IF") ? 4 : 2;
  for (const part of splitTopLevel(tokens.slice(start), ",")) {
    const table = resolveTable(tables, tableReference(readName(part, 0)), currentSchema);
    if (table) {
      tables.splice(tables.indexOf(table), 1);
    }
  }
}

function renameTables(tables: Table[], tokens: Token[], currentSchema: string) {
  for (const part of splitTopLevel(tokens.slice(2), ",")) {
    const from = readName(part, 0);
    const table = resolveTable(tables, tableReference(from), currentSchema);
    if (!table || !isWord(part[from.end], "TO")) {
      continue;
    }
    const to = readName(part, from.end + 1);
    const schema = to.schema || table.schema;
    const renamed = schema ? `${schema}.${to.name}` : to.name;
    // 기존 이름을 가리키던 FK 도 함께 변경
    for (const other of tables) {
      other.foreignKeys = other.foreignKeys.map((key) =>
        resolveTable(tables, key.refTable, other.schema) === table ? { ...key, refTable: renamed } : key,
      );
    }
    table.baseName = to.name;
    table.schema = schema;
  }
}

// 이름이 겹치는 테이블만 스키마를 붙이고, 참조 대상도 같은 이름으로 맞춤
function nameTables(tables: Table[]) {
  for (const table of tables) {
    const isDuplicated = tables.some(
      (other) => other !== table && other.baseName.toLowerCase() === table.baseName.toLowerCase(),
    );
    table.name = isDuplicated && table.schema ? `${table.schema}.${table.baseName}` : table.baseName;
  }
  for (const table of tables) {
    table.foreignKeys = table.foreignKeys.map((key) => ({
      ...key,
      refTable: resolveTable(tables, key.refTable, table.schema)?.name ?? key.refTable,
    }));
  }
}

// 괄호가 안 맞아도 다음 문장은 읽을 수 있게 괄호 깊이와 무관하게 나눔
function splitStatements(tokens: Token[]): Token[][] {
  const statements: Token[][] = [[]];
  for (const token of tokens) {
    if (isSymbol(token, ";")) {
      statements.push([]);
    } else {
      statements[statements.length - 1].push(token);
    }
  }
  return statements.filter((statement) => statement.length > 0);
}

function addTable(tables: Table[], table: Table, warnings: string[]) {
  if (!table.baseName) {
    warnings.push("이름이 빈 테이블을 제외했습니다");
    return;
  }
  const previous = tables.findIndex(
    (item) => isSameName(item.baseName, table.baseName) && isSameName(item.schema, table.schema),
  );
  if (previous >= 0) {
    warnings.push(`${table.baseName}: CREATE TABLE 이 두 번 있어 뒤의 정의를 사용합니다`);
    tables[previous] = table;
  } else {
    tables.push(table);
  }
}

function parseSchema(sql: string): Schema {
  const tables: Table[] = [];
  const warnings: string[] = [];
  // 대상 테이블보다 앞에 나온 ALTER, CREATE INDEX
  const pending: { statement: Token[]; apply: () => boolean }[] = [];
  let currentSchema = "";

  for (const statement of splitStatements(tokenize(sql))) {
    const [first, second] = statement;
    const schema = currentSchema;
    const isCreate = isWord(first, "CREATE");
    let apply: (() => boolean) | null = null;

    if (isWord(first, "USE")) {
      currentSchema = second?.text ?? "";
    } else if (isCreate && isWord(second, "UNIQUE") && isWord(statement[2], "INDEX")) {
      apply = () => applyCreateIndex(tables, statement, schema);
    } else if (isCreate && statement.slice(1, 4).some((token) => isWord(token, "TABLE"))) {
      const table = readCreateTable(statement, schema, warnings);
      if (table) {
        addTable(tables, table, warnings);
      }
    } else if (isWord(first, "ALTER") && isWord(second, "TABLE")) {
      apply = () => applyAlterTable(tables, statement, schema, warnings);
    } else if (isWord(first, "DROP") && isWord(second, "TABLE")) {
      dropTables(tables, statement, schema);
    } else if (isWord(first, "RENAME") && isWord(second, "TABLE")) {
      renameTables(tables, statement, schema);
    }

    if (apply && !apply()) {
      pending.push({ statement, apply });
    }
  }
  for (const { statement, apply } of pending) {
    if (!apply()) {
      const head = statement.slice(0, 3).map((token) => token.text).join(" ");
      warnings.push(`${head}: 대상 테이블의 CREATE TABLE 이 없어 제외했습니다`);
    }
  }
  nameTables(tables);

  for (const table of tables) {
    for (const column of table.columns) {
      column.isPrimary = table.primaryKey.some((name) => name.toLowerCase() === column.name.toLowerCase());
      column.isNullable = column.isNullable && !column.isPrimary;
      column.isUnique = table.uniqueKeys.some(
        (key) => key.columns.length === 1 && isSameName(key.columns[0], column.name),
      );
    }
  }
  return { tables, warnings };
}

/* 관계 */

// user_id 컬럼은 user, users 테이블의 단일 PK 를 가리킨다고 추정
function inferForeignKeys(tables: Table[]): Table[] {
  return tables.map((table) => {
    const inferred: ForeignKey[] = [];
    for (const column of table.columns) {
      const stem = /^(.+?)_id$/i.exec(column.name)?.[1];
      const isDeclared = table.foreignKeys.some((key) =>
        key.columns.some((name) => name.toLowerCase() === column.name.toLowerCase()),
      );
      if (!stem || isDeclared) {
        continue;
      }
      const candidates = [stem, `${stem}s`, `${stem}es`, stem.replace(/y$/i, "ies")];
      const parent = candidates
        .map((name) => resolveTable(tables, name, table.schema))
        .find((item) => item !== undefined);
      if (parent && parent !== table && parent.primaryKey.length === 1) {
        inferred.push({ columns: [column.name], refTable: parent.name, refColumns: parent.primaryKey, isInferred: true });
      }
    }
    return { ...table, foreignKeys: [...table.foreignKeys, ...inferred] };
  });
}

function sameColumns(left: string[], right: string[]): boolean {
  const normalized = right.map((name) => name.toLowerCase());
  return left.length === right.length && left.every((name) => normalized.includes(name.toLowerCase()));
}

function buildRelations(tables: Table[], warnings: string[]): Relation[] {
  const relations: Relation[] = [];
  for (const child of tables) {
    for (const key of child.foreignKeys) {
      const parent = findByName(tables, key.refTable);
      if (!parent) {
        warnings.push(`${child.name}: 참조 대상 ${key.refTable} 테이블이 없어 관계선을 뺐습니다`);
        continue;
      }
      const columns = key.columns.map((name) => findByName(child.columns, name));
      relations.push({
        child,
        parent,
        key,
        isOptional: columns.some((column) => column?.isNullable),
        isOneToOne:
          sameColumns(key.columns, child.primaryKey) || child.uniqueKeys.some((unique) => sameColumns(key.columns, unique.columns)),
        isIdentifying: columns.every((column) => column?.isPrimary),
      });
    }
  }
  return relations;
}

function isForeignColumn(table: Table, column: Column): boolean {
  return table.foreignKeys.some((key) => key.columns.some((name) => name.toLowerCase() === column.name.toLowerCase()));
}

function keyLabels(table: Table, column: Column): string[] {
  const labels: string[] = [];
  if (column.isPrimary) {
    labels.push("PK");
  }
  if (isForeignColumn(table, column)) {
    labels.push("FK");
  }
  if (column.isUnique) {
    labels.push("UK");
  }
  return labels;
}

function visibleColumns(table: Table, isKeyOnly: boolean): Column[] {
  return isKeyOnly ? table.columns.filter((column) => keyLabels(table, column).length > 0) : table.columns;
}

/* Mermaid */

// mermaid 속성의 타입과 이름에는 공백, 쉼표를 쓸 수 없음
function mermaidWord(value: string): string {
  const cleaned = value.replace(/,/g, "-").replace(/[^\p{L}\p{M}\p{N}_()[\]-]/gu, "_");
  // PK, FK, UK 는 mermaid 의 키 예약어
  if (/^(pk|fk|uk)$/i.test(cleaned)) {
    return `${cleaned}_`;
  }
  return /^[\p{L}_]/u.test(cleaned) ? cleaned : `_${cleaned}`;
}

function mermaidText(value: string): string {
  return value.replace(/["\r\n\t]+/g, " ").replace(/\p{Cc}/gu, "").trim();
}

// 엔티티 이름의 % 와 \ 는 mermaid 문법 오류를 냄
function mermaidEntity(name: string): string {
  return `"${mermaidText(name).replace(/%/g, "％").replace(/\\/g, "＼")}"`;
}

function toMermaid(tables: Table[], relations: Relation[], options: { isKeyOnly: boolean; hasComments: boolean }): string {
  const lines = ["erDiagram"];
  for (const table of tables) {
    const name = mermaidEntity(table.name);
    const columns = visibleColumns(table, options.isKeyOnly);
    if (columns.length === 0) {
      lines.push(`    ${name}`);
      continue;
    }
    lines.push(`    ${name} {`);
    for (const column of columns) {
      const parts = [mermaidWord(column.type), mermaidWord(column.name)];
      const labels = keyLabels(table, column);
      if (labels.length > 0) {
        parts.push(labels.join(", "));
      }
      if (options.hasComments && mermaidText(column.comment)) {
        parts.push(`"${mermaidText(column.comment)}"`);
      }
      lines.push(`        ${parts.join(" ")}`);
    }
    lines.push("    }");
  }

  for (const relation of relations) {
    const parentSide = relation.isOptional ? "|o" : "||";
    const line = relation.isIdentifying ? "--" : "..";
    const childSide = relation.isOneToOne ? "o|" : "o{";
    const label = mermaidText(relation.key.columns.join(", ")) + (relation.key.isInferred ? " (추정)" : "");
    lines.push(
      `    ${mermaidEntity(relation.parent.name)} ${parentSide}${line}${childSide} ${mermaidEntity(relation.child.name)} : "${label}"`,
    );
  }
  return lines.join("\n");
}

/* draw.io */

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/[\r\n\t]+/g, " ")
    // XML 1.0 에서 쓸 수 없는 문자
    .replace(/[\p{Cc}\uFFFE\uFFFF]/gu, "");
}

function textWidth(text: string): number {
  return [...text].reduce((sum, char) => sum + (char.charCodeAt(0) > 0x2e7f ? WIDE_CHAR_WIDTH : NARROW_CHAR_WIDTH), 0);
}

function headerText(table: Table, hasComments: boolean): string {
  return hasComments && table.comment ? `${table.name} (${table.comment})` : table.name;
}

function rowText(table: Table, column: Column, hasComments: boolean): string {
  const labels = keyLabels(table, column);
  const comment = hasComments && column.comment ? `  // ${column.comment}` : "";
  return `${labels.length > 0 ? `[${labels.join(",")}] ` : ""}${column.name} : ${column.type}${comment}`;
}

// 가장 긴 줄이 잘리지 않는 너비
function tableWidth(table: Table, options: { isKeyOnly: boolean; hasComments: boolean }): number {
  const rows = visibleColumns(table, options.isKeyOnly).map((column) => rowText(table, column, options.hasComments));
  const widest = Math.max(...[headerText(table, options.hasComments), ...rows].map(textWidth));
  return Math.max(MIN_TABLE_WIDTH, Math.ceil(widest) + TEXT_PADDING);
}

// 부모 테이블은 왼쪽, 자식 테이블은 오른쪽에 배치
function layoutTables(
  tables: Table[],
  relations: Relation[],
  options: { isKeyOnly: boolean; hasComments: boolean },
  metrics = { headerHeight: HEADER_HEIGHT, rowHeight: ROW_HEIGHT, widthScale: 1 },
): Map<Table, { x: number; y: number; width: number }> {
  const depths = new Map<Table, number>();
  const depthOf = (table: Table, visited: Set<Table>): number => {
    const known = depths.get(table);
    if (known !== undefined) {
      return known;
    }
    visited.add(table);
    const parents = relations.filter((relation) => relation.child === table && !visited.has(relation.parent));
    const depth = parents.reduce((max, relation) => Math.max(max, depthOf(relation.parent, visited) + 1), 0);
    visited.delete(table);
    depths.set(table, depth);
    return depth;
  };
  for (const table of tables) {
    depthOf(table, new Set());
  }

  const positions = new Map<Table, { x: number; y: number; width: number }>();
  const layers = [...new Set(depths.values())].sort((left, right) => left - right);
  let x = 0;
  for (const layer of layers) {
    const members = tables.filter((table) => depths.get(table) === layer);
    for (let start = 0; start < members.length; start += TABLES_PER_COLUMN) {
      let y = 0;
      const stack = members.slice(start, start + TABLES_PER_COLUMN);
      const width = Math.ceil(Math.max(...stack.map((table) => tableWidth(table, options))) * metrics.widthScale);
      for (const table of stack) {
        positions.set(table, { x, y, width });
        y += metrics.headerHeight + visibleColumns(table, options.isKeyOnly).length * metrics.rowHeight + ROW_GAP;
      }
      x += width + COLUMN_GAP;
    }
  }
  return positions;
}

function toDrawio(tables: Table[], relations: Relation[], options: { isKeyOnly: boolean; hasComments: boolean }): string {
  const positions = layoutTables(tables, relations, options);
  const tableIds = new Map<Table, string>();
  const rowIds = new Map<Column, string>();
  const cells: string[] = [];

  tables.forEach((table, tableIndex) => {
    const id = `t${tableIndex}`;
    tableIds.set(table, id);
    const columns = visibleColumns(table, options.isKeyOnly);
    const { x, y, width } = positions.get(table) ?? { x: 0, y: 0, width: MIN_TABLE_WIDTH };
    const height = HEADER_HEIGHT + columns.length * ROW_HEIGHT;
    const title = headerText(table, options.hasComments);
    cells.push(
      `<mxCell id="${id}" value="${escapeXml(title)}" style="swimlane;childLayout=stackLayout;horizontal=1;startSize=${HEADER_HEIGHT};horizontalStack=0;resizeParent=1;resizeParentMax=0;collapsible=1;marginBottom=0;fontStyle=1;html=0;" vertex="1" parent="1"><mxGeometry x="${x}" y="${y}" width="${width}" height="${height}" as="geometry"/></mxCell>`,
    );
    columns.forEach((column, columnIndex) => {
      const rowId = `${id}c${columnIndex}`;
      rowIds.set(column, rowId);
      const text = rowText(table, column, options.hasComments);
      cells.push(
        `<mxCell id="${rowId}" value="${escapeXml(text)}" style="text;align=left;verticalAlign=middle;spacingLeft=8;spacingRight=8;overflow=hidden;rotatable=0;points=[[0,0.5],[1,0.5]];portConstraint=eastwest;html=0;" vertex="1" parent="${id}"><mxGeometry y="${HEADER_HEIGHT + columnIndex * ROW_HEIGHT}" width="${width}" height="${ROW_HEIGHT}" as="geometry"/></mxCell>`,
      );
    });
  });

  relations.forEach((relation, index) => {
    const startArrow = relation.isOneToOne ? "ERzeroToOne" : "ERzeroToMany";
    const endArrow = relation.isOptional ? "ERzeroToOne" : "ERmandOne";
    const dashed = relation.isIdentifying ? 0 : 1;
    // 복합 FK 는 컬럼 쌍마다 선을 그음
    relation.key.columns.forEach((columnName, pairIndex) => {
      const childColumn = findByName(relation.child.columns, columnName);
      const parentName = relation.key.refColumns[pairIndex] ?? relation.parent.primaryKey[pairIndex] ?? "";
      const parentColumn = findByName(relation.parent.columns, parentName);
      const source = (childColumn && rowIds.get(childColumn)) ?? tableIds.get(relation.child);
      const target = (parentColumn && rowIds.get(parentColumn)) ?? tableIds.get(relation.parent);
      cells.push(
        `<mxCell id="r${index}_${pairIndex}" value="${relation.key.isInferred ? "추정" : ""}" style="edgeStyle=entityRelationEdgeStyle;rounded=0;startArrow=${startArrow};startFill=0;endArrow=${endArrow};endFill=0;dashed=${dashed};html=0;" edge="1" parent="1" source="${source}" target="${target}"><mxGeometry relative="1" as="geometry"/></mxCell>`,
      );
    });
  });

  return `<mxfile><diagram name="ERD"><mxGraphModel grid="1" gridSize="10"><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells.join("")}</root></mxGraphModel></diagram></mxfile>`;
}

/* Excalidraw */

interface SketchBox {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

// 표 하나는 한 그룹으로 묶고, 관계선은 컬럼 칸에 붙여 표를 옮기면 따라오게 함
function toExcalidraw(
  tables: Table[],
  relations: Relation[],
  options: { isKeyOnly: boolean; hasComments: boolean },
): ExcalidrawElementSkeleton[] {
  const metrics = { headerHeight: SKETCH_HEADER_HEIGHT, rowHeight: SKETCH_ROW_HEIGHT, widthScale: SKETCH_WIDTH_SCALE };
  const positions = layoutTables(tables, relations, options, metrics);
  const headers = new Map<Table, SketchBox>();
  const rows = new Map<Column, SketchBox>();
  const elements: ExcalidrawElementSkeleton[] = [];
  const style = { strokeWidth: 1, roughness: 0, fillStyle: "solid" as const, strokeColor: "#1e1e1e" };

  const addBox = (box: SketchBox, text: string, groupId: string, backgroundColor: string, textAlign: "left" | "center") => {
    elements.push({
      type: "rectangle",
      ...box,
      ...style,
      backgroundColor,
      groupIds: [groupId],
      label: { text, fontSize: 16, fontFamily: SKETCH_FONT_FAMILY, textAlign },
    });
  };

  tables.forEach((table, tableIndex) => {
    const id = `t${tableIndex}`;
    const { x, y, width } = positions.get(table) ?? { x: 0, y: 0, width: MIN_TABLE_WIDTH };
    const header = { id, x, y, width, height: SKETCH_HEADER_HEIGHT };
    headers.set(table, header);
    addBox(header, headerText(table, options.hasComments), `g${id}`, "#d0ebff", "center");

    visibleColumns(table, options.isKeyOnly).forEach((column, columnIndex) => {
      const rowY = y + SKETCH_HEADER_HEIGHT + columnIndex * SKETCH_ROW_HEIGHT;
      const row = { id: `${id}c${columnIndex}`, x, y: rowY, width, height: SKETCH_ROW_HEIGHT };
      rows.set(column, row);
      addBox(row, rowText(table, column, options.hasComments), `g${id}`, "#ffffff", "left");
    });
  });

  relations.forEach((relation, index) => {
    relation.key.columns.forEach((columnName, pairIndex) => {
      const childColumn = findByName(relation.child.columns, columnName);
      const parentName = relation.key.refColumns[pairIndex] ?? relation.parent.primaryKey[pairIndex] ?? "";
      const parentColumn = findByName(relation.parent.columns, parentName);
      const source = (childColumn && rows.get(childColumn)) ?? headers.get(relation.child);
      const target = (parentColumn && rows.get(parentColumn)) ?? headers.get(relation.parent);
      if (!source || !target) {
        return;
      }

      const isSameColumn = source.x === target.x;
      const isChildRight = source.x > target.x;
      const startX = isChildRight || isSameColumn ? source.x : source.x + source.width;
      const endX = isChildRight ? target.x + target.width : target.x;
      const startY = source.y + source.height / 2;
      const dx = endX - startX;
      const dy = target.y + target.height / 2 - startY;
      // 같은 열의 표는 바깥으로 돌아서 연결
      const path: [number, number][] = isSameColumn
        ? [[0, 0], [-SKETCH_LOOP_OFFSET, 0], [-SKETCH_LOOP_OFFSET, dy], [dx, dy]]
        : [[0, 0], [dx, dy]];

      elements.push({
        type: "arrow",
        id: `r${index}_${pairIndex}`,
        x: startX,
        y: startY,
        points: path as unknown as Extract<ExcalidrawElementSkeleton, { type: "line" }>["points"],
        start: { id: source.id },
        end: { id: target.id },
        startArrowhead: relation.isOneToOne ? "crowfoot_one" : "crowfoot_many",
        endArrowhead: "crowfoot_one",
        strokeStyle: relation.isIdentifying ? "solid" : "dashed",
        strokeWidth: 1,
        roughness: 0,
      });
    });
  });
  return elements;
}

// 편집기를 열지 않고 저장할 때 사용
async function buildExcalidrawFile(skeleton: ExcalidrawElementSkeleton[]): Promise<string> {
  const { convertToExcalidrawElements } = await import("@excalidraw/excalidraw");
  const elements = convertToExcalidrawElements(skeleton, { regenerateIds: false });
  return JSON.stringify({
    type: "excalidraw",
    version: 2,
    source: window.location.origin,
    elements,
    appState: { viewBackgroundColor: "#ffffff" },
    files: {},
  });
}

/* 렌더링과 저장 */

let renderSequence = 0;

async function renderDiagram(code: string): Promise<Diagram> {
  // 용량이 커서 이 도구를 열 때만 불러옴
  const { default: mermaid } = await import("mermaid");
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    theme: "default",
    // foreignObject 가 있으면 PNG 변환이 막힘
    htmlLabels: false,
    maxTextSize: 500000,
    er: { useMaxWidth: false },
  });
  renderSequence += 1;
  const { svg } = await mermaid.render(`sql-erd-${renderSequence}`, code);
  const element = new DOMParser().parseFromString(svg, "text/html").querySelector("svg");
  if (!element) {
    throw new Error("SVG 를 만들지 못했습니다");
  }
  const [, , width, height] = (element.getAttribute("viewBox") ?? "0 0 800 600").split(/\s+/).map(Number);
  element.setAttribute("width", String(Math.ceil(width)));
  element.setAttribute("height", String(Math.ceil(height)));
  element.style.maxWidth = "none";
  element.style.backgroundColor = "white";
  return { svg: new XMLSerializer().serializeToString(element), width, height };
}

function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function downloadBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

function renderPng(diagram: Diagram): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      // 브라우저의 canvas 크기 제한을 넘지 않도록 배율 조정
      const scale = Math.min(PNG_SCALE, PNG_MAX_SIDE / diagram.width, PNG_MAX_SIDE / diagram.height);
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(diagram.width * scale);
      canvas.height = Math.ceil(diagram.height * scale);
      const context = canvas.getContext("2d");
      if (!context) {
        reject(new Error("canvas 를 사용할 수 없습니다"));
        return;
      }
      context.fillStyle = "white";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("PNG 변환에 실패했습니다"))), "image/png");
    };
    image.onerror = () => reject(new Error("SVG 를 읽지 못했습니다"));
    image.src = svgDataUrl(diagram.svg);
  });
}

/* 컴포넌트 */

function Option({ label, checked, onChange }: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="flex items-center gap-2 text-xs text-[var(--foreground)]">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      {label}
    </label>
  );
}

// draw.io 공식 embed 모드, 메시지로 XML 을 주고받음
function DrawioEditor({ xml, onChange }: { xml: string; onChange: (xml: string) => void }) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [initialXml] = useState(xml);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const frame = frameRef.current?.contentWindow;
      if (!frame || event.source !== frame || event.origin !== DRAWIO_ORIGIN || typeof event.data !== "string") {
        return;
      }
      let message: { event?: string; xml?: string };
      try {
        message = JSON.parse(event.data);
      } catch {
        // JSON 이 아닌 메시지는 편집기 프로토콜이 아님
        return;
      }
      if (message.event === "init") {
        frame.postMessage(JSON.stringify({ action: "load", xml: initialXml, autosave: 1 }), DRAWIO_ORIGIN);
      } else if ((message.event === "autosave" || message.event === "save") && message.xml) {
        onChange(message.xml);
      }
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [initialXml, onChange]);

  return <iframe ref={frameRef} src={DRAWIO_EMBED_URL} title="draw.io 편집기" className="h-full w-full border-0" />;
}

export default function SqlErd({ tool }: { tool: ToolItem }) {
  const [sql, setSql] = useState(SAMPLE_SQL);
  const [isKeyOnly, setIsKeyOnly] = useState(false);
  const [hasComments, setHasComments] = useState(true);
  const [shouldInfer, setShouldInfer] = useState(false);
  const [result, setResult] = useState<{ code: string; diagram?: Diagram; error?: string }>({ code: "" });
  const [exportError, setExportError] = useState("");
  // null 이면 미리보기 영역에 맞춤
  const [zoom, setZoom] = useState<number | null>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const { copy, isCopied } = useCopyToClipboard();

  const { code, drawio, sketch, warnings, tableCount, relationCount } = useMemo(() => {
    const schema = parseSchema(sql);
    const tables = shouldInfer ? inferForeignKeys(schema.tables) : schema.tables;
    const messages = [...schema.warnings];
    const relations = buildRelations(tables, messages);
    const options = { isKeyOnly, hasComments };
    return {
      code: tables.length > 0 ? toMermaid(tables, relations, options) : "",
      drawio: tables.length > 0 ? toDrawio(tables, relations, options) : "",
      sketch: toExcalidraw(tables, relations, options),
      warnings: messages,
      tableCount: tables.length,
      relationCount: relations.length,
    };
  }, [sql, isKeyOnly, hasComments, shouldInfer]);

  useEffect(() => {
    if (!code) {
      return;
    }
    let isStale = false;
    const timer = window.setTimeout(() => {
      renderDiagram(code)
        .then((diagram) => {
          if (!isStale) {
            setResult({ code, diagram });
          }
        })
        .catch((error: unknown) => {
          if (!isStale) {
            setResult({ code, error: error instanceof Error ? error.message : String(error) });
          }
        });
    }, RENDER_DELAY_MS);
    return () => {
      isStale = true;
      window.clearTimeout(timer);
    };
  }, [code]);

  // 입력이 바뀐 직후의 이전 그림은 저장하지 못하게 함
  const diagram = code && result.code === code ? result.diagram : undefined;
  const renderError = code && result.code === code ? result.error : undefined;

  const [tab, setTab] = useState<PreviewTab>("mermaid");
  // 편집기는 연 시점의 그림을 유지해 SQL 을 고쳐도 편집 내용이 사라지지 않게 함
  const [drawioSnapshot, setDrawioSnapshot] = useState<{ version: number; source: string } | null>(null);
  const [sketchSnapshot, setSketchSnapshot] = useState<{
    version: number;
    source: string;
    skeleton: ExcalidrawElementSkeleton[];
  } | null>(null);
  const editedDrawioRef = useRef("");
  const serializeSketchRef = useRef<(() => string) | null>(null);

  const openDrawio = () => {
    editedDrawioRef.current = "";
    setDrawioSnapshot((previous) => ({ version: (previous?.version ?? 0) + 1, source: drawio }));
  };

  const openSketch = () => {
    serializeSketchRef.current = null;
    setSketchSnapshot((previous) => ({ version: (previous?.version ?? 0) + 1, source: drawio, skeleton: sketch }));
  };

  const selectTab = (next: PreviewTab) => {
    setTab(next);
    if (next === "drawio" && !drawioSnapshot) {
      openDrawio();
    }
    if (next === "excalidraw" && !sketchSnapshot) {
      openSketch();
    }
  };

  const changeDrawio = useCallback((xml: string) => {
    editedDrawioRef.current = xml;
  }, []);

  const isStale =
    (tab === "drawio" && drawioSnapshot && drawioSnapshot.source !== drawio) ||
    (tab === "excalidraw" && sketchSnapshot && sketchSnapshot.source !== drawio);

  const changeZoom = (factor: number) => {
    if (!diagram) {
      return;
    }
    const current = zoom ?? (imageRef.current?.clientWidth ?? diagram.width) / diagram.width;
    setZoom(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, current * factor)));
  };

  const savePng = () => {
    if (!diagram) {
      return;
    }
    setExportError("");
    renderPng(diagram)
      .then((blob) => downloadBlob(blob, "erd.png"))
      .catch((error: unknown) => setExportError(error instanceof Error ? error.message : String(error)));
  };

  const saveText = (text: string, type: string, fileName: string) => downloadBlob(new Blob([text], { type }), fileName);

  const changeSql = (text: string) => {
    setExportError("");
    setSql(text);
  };

  const saveDrawio = () => saveText(editedDrawioRef.current || drawio, "application/xml", "erd.drawio");

  const saveSketch = () => {
    setExportError("");
    const edited = serializeSketchRef.current?.();
    Promise.resolve(edited ?? buildExcalidrawFile(sketch))
      .then((text) => saveText(text, "application/json", "erd.excalidraw"))
      .catch((error: unknown) => setExportError(error instanceof Error ? error.message : String(error)));
  };

  const openFile = (file: File | undefined) => {
    file
      ?.text()
      .then(changeSql)
      .catch(() => setExportError("파일을 읽지 못했습니다"));
  };

  return (
    <ToolPage>
      <ToolHeader title={tool.title} description={tool.desc} />

      <ToolInfoPanel
        icon="E"
        title="SQL to ERD"
        description="MySQL 의 CREATE TABLE, ALTER TABLE 문을 읽어 ERD 를 만듭니다. SQL 은 브라우저 밖으로 전송되지 않습니다. draw.io 편집 탭은 외부 편집기(embed.diagrams.net)를, Excalidraw 편집 탭은 외부 글꼴을 불러옵니다."
        chips={["Mermaid", "PNG / SVG", "draw.io", "Excalidraw"]}
      />

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-5">
          <ToolCard>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <ToolBadge>SQL Script</ToolBadge>
              <label className="cursor-pointer text-xs font-semibold text-[var(--foreground)] underline">
                .sql 파일 열기
                <input
                  type="file"
                  accept=".sql,.ddl,.txt"
                  className="sr-only"
                  onChange={(event) => {
                    openFile(event.target.files?.[0]);
                    event.target.value = "";
                  }}
                />
              </label>
            </div>
            <ToolTextarea
              aria-label="SQL 스크립트"
              value={sql}
              onChange={(event) => changeSql(event.target.value)}
              placeholder="CREATE TABLE users (id BIGINT PRIMARY KEY);"
              className="min-h-[360px]"
              spellCheck={false}
            />
            <div className="flex flex-wrap gap-4">
              <Option label="키 컬럼만" checked={isKeyOnly} onChange={setIsKeyOnly} />
              <Option label="주석 표시" checked={hasComments} onChange={setHasComments} />
              <Option label="*_id 이름으로 관계 추정" checked={shouldInfer} onChange={setShouldInfer} />
            </div>
            <p role="status" className="text-xs text-[var(--muted)]">
              테이블 {tableCount}개, 관계 {relationCount}개
            </p>
            {warnings.length > 0 && (
              <ul className="flex flex-col gap-1 text-xs text-amber-700 dark:text-amber-400">
                {warnings.map((warning, index) => (
                  <li key={index}>{warning}</li>
                ))}
              </ul>
            )}
          </ToolCard>

          <ToolCard>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <ToolBadge>Mermaid</ToolBadge>
              <div className="flex flex-wrap gap-2">
                <ToolActionButton type="button" tone="teal" disabled={!code} onClick={() => copy(code, "code")}>
                  {isCopied("code") ? "Copied!" : "Copy"}
                </ToolActionButton>
                <ToolActionButton
                  type="button"
                  tone="teal"
                  disabled={!code}
                  onClick={() => copy(`\`\`\`mermaid\n${code}\n\`\`\``, "markdown")}
                >
                  {isCopied("markdown") ? "Copied!" : "Markdown 블록 복사"}
                </ToolActionButton>
              </div>
            </div>
            <ToolCodeOutput className="max-h-[420px] min-h-[120px]">{code || "CREATE TABLE 문을 입력해 주세요."}</ToolCodeOutput>
          </ToolCard>
        </div>

        <div className="flex min-w-0 flex-col gap-5 xl:col-span-2">
          <ToolCard>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <ToolBadge>Diagram</ToolBadge>
              <div className="flex flex-wrap gap-2">
                <ToolActionButton type="button" disabled={!diagram} onClick={savePng}>
                  PNG
                </ToolActionButton>
                <ToolActionButton
                  type="button"
                  disabled={!diagram}
                  onClick={() => diagram && saveText(diagram.svg, "image/svg+xml", "erd.svg")}
                >
                  SVG
                </ToolActionButton>
                <ToolActionButton
                  type="button"
                  tone="purple"
                  disabled={!drawio && !drawioSnapshot}
                  onClick={saveDrawio}
                >
                  .drawio
                </ToolActionButton>
                <ToolActionButton type="button" tone="purple" disabled={!drawio && !sketchSnapshot} onClick={saveSketch}>
                  .excalidraw
                </ToolActionButton>
              </div>
            </div>
            <div role="tablist" className="flex flex-wrap gap-2">
              {PREVIEW_TABS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={tab === item.id}
                  disabled={item.id !== "mermaid" && !drawio}
                  onClick={() => selectTab(item.id)}
                  className={`cursor-pointer rounded-xl border px-4 py-1.5 text-xs font-semibold text-[var(--foreground)] disabled:cursor-not-allowed disabled:opacity-50 ${
                    tab === item.id
                      ? "border-[color:var(--utc-to-local-output-border)] bg-[var(--utc-to-local-output-bg)]"
                      : "border-[color:var(--card-border)] bg-[var(--surface-muted)]"
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
            {isStale && (
              <div className="flex flex-wrap items-center gap-2 text-xs text-amber-700 dark:text-amber-400">
                <span>SQL 이나 옵션이 바뀌었습니다. 다시 만들면 직접 편집한 내용은 사라집니다.</span>
                <ToolActionButton type="button" tone="orange" onClick={tab === "drawio" ? openDrawio : openSketch}>
                  다시 만들기
                </ToolActionButton>
              </div>
            )}
            {drawioSnapshot && (
              <div className={tab === "drawio" ? "h-[75vh] overflow-hidden rounded-2xl bg-white" : "hidden"}>
                <DrawioEditor key={drawioSnapshot.version} xml={drawioSnapshot.source} onChange={changeDrawio} />
              </div>
            )}
            {sketchSnapshot && (
              <div className={tab === "excalidraw" ? "h-[75vh] overflow-hidden rounded-2xl" : "hidden"}>
                <ExcalidrawEditor
                  key={sketchSnapshot.version}
                  skeleton={sketchSnapshot.skeleton}
                  onReady={(serialize) => {
                    serializeSketchRef.current = serialize;
                  }}
                />
              </div>
            )}
            <div className={tab === "mermaid" ? "flex flex-wrap items-center gap-2" : "hidden"}>
              <ToolActionButton type="button" tone="neutral" aria-label="축소" disabled={!diagram} onClick={() => changeZoom(1 / ZOOM_STEP)}>
                −
              </ToolActionButton>
              <ToolActionButton type="button" tone="neutral" aria-label="확대" disabled={!diagram} onClick={() => changeZoom(ZOOM_STEP)}>
                +
              </ToolActionButton>
              <ToolActionButton type="button" tone="neutral" disabled={!diagram} onClick={() => setZoom(1)}>
                100%
              </ToolActionButton>
              <ToolActionButton type="button" tone="neutral" disabled={!diagram} onClick={() => setZoom(null)}>
                화면 맞춤
              </ToolActionButton>
              <span className="text-xs text-[var(--muted)]">{zoom === null ? "맞춤" : `${Math.round(zoom * 100)}%`}</span>
            </div>
            <div
              className={
                tab === "mermaid"
                  ? "max-h-[70vh] min-h-[240px] overflow-auto rounded-2xl border border-[color:var(--card-border)] bg-white p-3"
                  : "hidden"
              }
            >
              {diagram && (
                // eslint-disable-next-line @next/next/no-img-element -- 생성한 SVG 를 그대로 표시
                <img
                  ref={imageRef}
                  src={svgDataUrl(diagram.svg)}
                  width={diagram.width * (zoom ?? 1)}
                  height={diagram.height * (zoom ?? 1)}
                  alt="ERD 미리보기"
                  className={zoom === null ? "mx-auto h-auto max-h-[calc(70vh-2rem)] w-auto max-w-full" : "max-w-none"}
                />
              )}
              {!diagram && <p className="text-xs text-neutral-500">{code && !renderError ? "그리는 중" : "표시할 그림이 없습니다."}</p>}
            </div>
            {(renderError || exportError) && (
              <p role="alert" className="break-words text-xs text-red-600 dark:text-red-400">
                {renderError || exportError}
              </p>
            )}
          </ToolCard>
        </div>
      </div>
    </ToolPage>
  );
}
