#!/usr/bin/env node
/**
 * Pragmatic TypeScript declaration extractor powered by the TypeScript Compiler API.
 *
 * Moves top-level declarations (`function`, `const`/`let`/`var`, `class`, `interface`,
 * `type`, `enum`) from `--from <file>` into `--to <file>`, generates minimal required
 * imports (preserving `type` modifiers, aliases, and `.js`/bundler specifier style),
 * prunes unused imports from the source module, and updates same-project references.
 *
 * Usage:
 *   node scripts/extract-module.mjs \
 *     --from connector-v3/src/runtime/agent-config/drivers.ts \
 *     --symbols claudeSettingsPath,claudeDirOf,claudeDriver \
 *     --to connector-v3/src/runtime/agent-config/vendor-drivers/claude.ts \
 *     [--reexport] [--dry-run] [--project <tsconfig.json>]
 */

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), "..");

/**
 * Resolve `typescript` from the nearest subproject `node_modules` (since the
 * repository root intentionally has no root `package.json`).
 */
function loadTypeScript(hintDir) {
  const candidates = [];
  if (hintDir) {
    let cur = path.resolve(hintDir);
    while (true) {
      const pkg = path.join(cur, "package.json");
      if (fs.existsSync(pkg)) candidates.push(pkg);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  for (const sub of ["connector-v3", "web-v3", "desktop-v3"]) {
    const pkg = path.join(REPO_ROOT, sub, "package.json");
    if (fs.existsSync(pkg)) candidates.push(pkg);
  }
  candidates.push(SCRIPT_PATH);

  for (const anchor of candidates) {
    try {
      const req = createRequire(anchor);
      return req("typescript");
    } catch {
      // Try next anchor.
    }
  }
  throw new Error(
    "Unable to load 'typescript'. Run `corepack yarn install` in connector-v3, web-v3, or desktop-v3 first.",
  );
}

function toPosix(p) {
  return p.split(path.sep).join("/");
}

function detectUseJsExtension(ts, compilerOptions, sourceFiles) {
  const mr = compilerOptions?.moduleResolution;
  if (
    mr === ts.ModuleResolutionKind.Node16 ||
    mr === ts.ModuleResolutionKind.NodeNext
  ) {
    return true;
  }
  if (mr === ts.ModuleResolutionKind.Bundler) {
    return false;
  }
  for (const sf of sourceFiles) {
    if (!sf) continue;
    for (const stmt of sf.statements) {
      if (
        (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) &&
        stmt.moduleSpecifier &&
        ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        const spec = stmt.moduleSpecifier.text;
        if (spec.startsWith(".")) {
          if (/\.(?:c|m)?js$/u.test(spec)) return true;
          if (!path.posix.extname(spec)) return false;
        }
      }
    }
  }
  return true;
}

function runtimeExtensionForSource(filePath, useJsExtension) {
  const ext = path.extname(filePath);
  if (!useJsExtension) return "";
  if (ext === ".mts") return ".mjs";
  if (ext === ".cts") return ".cjs";
  if (ext === ".ts" || ext === ".tsx") return ".js";
  return ext;
}

function stripKnownSourceExt(filePath) {
  return filePath.replace(/\.(?:d\.ts|tsx|ts|mts|cts|jsx|js|mjs|cjs)$/u, "");
}

function buildRelativeModuleSpecifier(fromFile, targetFile, useJsExtension) {
  const fromDir = path.dirname(fromFile);
  const targetNoExt = stripKnownSourceExt(targetFile);
  const targetWithExt = targetNoExt + runtimeExtensionForSource(targetFile, useJsExtension);
  let rel = toPosix(path.relative(fromDir, targetWithExt));
  if (!useJsExtension && (rel === "index" || rel.endsWith("/index"))) {
    rel = rel === "index" ? "." : rel.slice(0, -"/index".length);
  }
  if (!rel.startsWith(".")) {
    rel = `./${rel}`;
  }
  return rel;
}

function rewriteImportedModuleSpecifier(origSpec, fromFile, toFile, useJsExtension) {
  if (!origSpec.startsWith(".")) {
    return origSpec;
  }
  const absTarget = path.resolve(path.dirname(fromFile), origSpec);
  let rel = toPosix(path.relative(path.dirname(toFile), absTarget));
  if (!rel.startsWith(".")) {
    rel = `./${rel}`;
  }
  // If original specifier omitted extension, keep it omitted; if it had one, path.resolve kept it.
  if (!useJsExtension && /\.(?:tsx|ts)$/u.test(rel)) {
    rel = stripKnownSourceExt(rel);
  }
  return rel;
}

function buildCallerToTargetSpecifier(origSpecToFrom, callerFile, toFile, tsconfigDir, compilerOptions, useJsExtension) {
  // Preserve `@/*` path alias style when caller originally imported `--from` via `@/...`.
  if (
    origSpecToFrom.startsWith("@/") &&
    tsconfigDir &&
    compilerOptions?.paths?.["@/*"]?.[0] === "./*"
  ) {
    const relFromRoot = toPosix(path.relative(tsconfigDir, stripKnownSourceExt(toFile)));
    if (!relFromRoot.startsWith("..")) {
      const ext = runtimeExtensionForSource(toFile, useJsExtension);
      let spec = `@/${relFromRoot}${ext}`;
      if (!useJsExtension && spec.endsWith("/index")) {
        spec = spec.slice(0, -"/index".length);
      }
      return spec;
    }
  }
  return buildRelativeModuleSpecifier(callerFile, toFile, useJsExtension);
}

function hasModifier(ts, node, kind) {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return Boolean(mods?.some((m) => m.kind === kind));
}

function getAttachedLeadingStart(ts, sourceText, stmt, sf) {
  const tokenStart = stmt.getStart(sf);
  const ranges = ts.getLeadingCommentRanges(sourceText, stmt.pos);
  if (!ranges || ranges.length === 0) {
    return lineStartOf(sourceText, tokenStart);
  }
  // Walk backwards across contiguous doc/line comments that hug the declaration
  // (no blank line separating them, and excluding `// ── ...` section banners).
  let start = tokenStart;
  for (let i = ranges.length - 1; i >= 0; i--) {
    const r = ranges[i];
    const between = sourceText.slice(r.end, start);
    const newlineCount = (between.match(/\n/gu) ?? []).length;
    if (newlineCount > 1) break;
    const commentText = sourceText.slice(r.pos, r.end);
    if (/^\/\/\s*[─═=-]{3,}/u.test(commentText.trim())) break;
    start = r.pos;
  }
  return lineStartOf(sourceText, start);
}

function lineStartOf(text, offset) {
  let idx = offset;
  while (idx > 0 && text[idx - 1] !== "\n") {
    const ch = text[idx - 1];
    if (ch !== " " && ch !== "\t") return offset;
    idx--;
  }
  return idx;
}

function singleLineRemovalEnd(text, endOffset) {
  let idx = endOffset;
  while (idx < text.length && (text[idx] === " " || text[idx] === "\t")) idx++;
  if (text[idx] === "\r") idx++;
  if (text[idx] === "\n") idx++;
  return idx;
}

function expandRemovalEnd(text, endOffset) {
  const idx = singleLineRemovalEnd(text, endOffset);
  // Collapse one extra trailing blank line so declaration deletions don't leave double blank gaps.
  let look = idx;
  while (look < text.length && (text[look] === " " || text[look] === "\t")) look++;
  if (text[look] === "\r" && text[look + 1] === "\n") return look + 2;
  if (text[look] === "\n") return look + 1;
  return idx;
}

function ensureExportedStatementText(ts, sourceText, stmt, sf, attachStart) {
  const prefix = sourceText.slice(attachStart, stmt.getStart(sf));
  const body = sourceText.slice(stmt.getStart(sf), stmt.getEnd());
  if (hasModifier(ts, stmt, ts.SyntaxKind.ExportKeyword)) {
    return prefix + body;
  }
  const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
  const decorators = mods?.filter((m) => ts.isDecorator(m)) ?? [];
  if (decorators.length === 0) {
    return `${prefix}export ${body}`;
  }
  const lastDec = decorators[decorators.length - 1];
  const relAfterDec = lastDec.getEnd() - stmt.getStart(sf);
  const head = body.slice(0, relAfterDec);
  const tail = body.slice(relAfterDec).replace(/^\s+/u, (ws) => (ws.includes("\n") ? ws : " "));
  return `${prefix}${head}${tail.startsWith("\n") ? "\nexport " + tail.slice(1) : "export" + tail}`;
}

function parseImportRecord(ts, stmt) {
  const moduleSpec = stmt.moduleSpecifier.text;
  const clause = stmt.importClause;
  if (!clause) {
    return {
      stmt,
      moduleSpec,
      isSideEffect: true,
      clauseTypeOnly: false,
      defaultBinding: null,
      namespaceBinding: null,
      namedBindings: [],
    };
  }
  const clauseTypeOnly = Boolean(clause.isTypeOnly);
  const defaultBinding = clause.name
    ? {
        localName: clause.name.text,
        isTypeOnly: clauseTypeOnly,
        declNode: clause,
      }
    : null;
  let namespaceBinding = null;
  const namedBindings = [];
  if (clause.namedBindings) {
    if (ts.isNamespaceImport(clause.namedBindings)) {
      namespaceBinding = {
        localName: clause.namedBindings.name.text,
        isTypeOnly: clauseTypeOnly,
        declNode: clause.namedBindings,
      };
    } else if (ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) {
        namedBindings.push({
          importedName: el.propertyName ? el.propertyName.text : el.name.text,
          localName: el.name.text,
          isTypeOnly: clauseTypeOnly || Boolean(el.isTypeOnly),
          declNode: el,
        });
      }
    }
  }
  return {
    stmt,
    moduleSpec,
    isSideEffect: false,
    clauseTypeOnly,
    defaultBinding,
    namespaceBinding,
    namedBindings,
  };
}

function renderImportLine({ moduleSpec, defaultBinding, namespaceBinding, namedBindings, preferClauseTypeOnly = false }) {
  if (!defaultBinding && !namespaceBinding && namedBindings.length === 0) {
    return null;
  }
  if (namespaceBinding) {
    const typeKw = namespaceBinding.isTypeOnly ? "type " : "";
    if (defaultBinding) {
      return `import ${defaultBinding.localName}, * as ${namespaceBinding.localName} from "${moduleSpec}";`;
    }
    return `import ${typeKw}* as ${namespaceBinding.localName} from "${moduleSpec}";`;
  }

  const sortedNamed = [...namedBindings].sort((a, b) => {
    const ak = a.importedName === a.localName ? a.localName : `${a.importedName}:${a.localName}`;
    const bk = b.importedName === b.localName ? b.localName : `${b.importedName}:${b.localName}`;
    return ak.localeCompare(bk);
  });

  const allTypeOnly =
    (!defaultBinding || defaultBinding.isTypeOnly) &&
    sortedNamed.every((n) => n.isTypeOnly) &&
    (Boolean(defaultBinding?.isTypeOnly) || (preferClauseTypeOnly && sortedNamed.length > 0));

  const parts = [];
  if (defaultBinding) {
    parts.push(defaultBinding.localName);
  }
  if (sortedNamed.length > 0) {
    const specs = sortedNamed.map((n) => {
      const aliasPart = n.importedName === n.localName ? n.localName : `${n.importedName} as ${n.localName}`;
      const inlineType = !allTypeOnly && n.isTypeOnly ? "type " : "";
      return `${inlineType}${aliasPart}`;
    });
    parts.push(`{ ${specs.join(", ")} }`);
  }
  const importHead = allTypeOnly ? "import type" : "import";
  return `${importHead} ${parts.join(", ")} from "${moduleSpec}";`;
}

function renderExportFromLine({ moduleSpec, namedSpecs, clauseTypeOnly = false }) {
  if (namedSpecs.length === 0) return null;
  const allType = clauseTypeOnly && namedSpecs.every((s) => s.isTypeOnly);
  const specs = namedSpecs.map((s) => {
    const aliasPart = s.localName === s.exportedName ? s.exportedName : `${s.localName} as ${s.exportedName}`;
    const inlineType = !allType && s.isTypeOnly ? "type " : "";
    return `${inlineType}${aliasPart}`;
  });
  return `${allType ? "export type" : "export"} { ${specs.join(", ")} } from "${moduleSpec}";`;
}

function applyTextEdits(sourceText, edits) {
  if (edits.length === 0) return sourceText;
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let out = sourceText;
  let prevStart = Infinity;
  for (const e of sorted) {
    if (e.end > prevStart) {
      throw new Error(`Overlapping text edits detected ([${e.start}, ${e.end}] vs ${prevStart}).`);
    }
    out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
    prevStart = e.start;
  }
  return out;
}

function loadProgramForFile(ts, fromFile, explicitProject, extraFiles = []) {
  const searchDir = path.dirname(fromFile);
  const cfgPath = explicitProject
    ? path.resolve(explicitProject)
    : ts.findConfigFile(searchDir, ts.sys.fileExists, "tsconfig.json");

  if (cfgPath && fs.existsSync(cfgPath)) {
    const cfgFile = ts.readConfigFile(cfgPath, ts.sys.readFile);
    if (cfgFile.error) {
      throw new Error(`Failed reading ${cfgPath}: ${ts.flattenDiagnosticMessageText(cfgFile.error.messageText, "\n")}`);
    }
    const tsconfigDir = path.dirname(cfgPath);
    const parsed = ts.parseJsonConfigFileContent(cfgFile.config, ts.sys, tsconfigDir);
    const rootNames = [...new Set([...parsed.fileNames, fromFile, ...extraFiles.filter((f) => fs.existsSync(f))])];
    const program = ts.createProgram(rootNames, parsed.options);
    return { program, compilerOptions: parsed.options, tsconfigPath: cfgPath, tsconfigDir };
  }

  // Fallback for standalone directories / temp test fixtures without a tsconfig.json.
  const dirFiles = collectTsFilesInDir(path.dirname(fromFile));
  const compilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    jsx: ts.JsxEmit.ReactJSX,
    strict: true,
    skipLibCheck: true,
  };
  const rootNames = [...new Set([...dirFiles, fromFile, ...extraFiles.filter((f) => fs.existsSync(f))])];
  const program = ts.createProgram(rootNames, compilerOptions);
  return { program, compilerOptions, tsconfigPath: null, tsconfigDir: null };
}

function collectTsFilesInDir(rootDir) {
  const out = [];
  if (!fs.existsSync(rootDir)) return out;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "dist" || entry.name === "build") {
      continue;
    }
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFilesInDir(full));
    } else if (/\.(?:ts|tsx|mts|cts)$/u.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Programmatic entry point for extracting top-level symbols from `from` to `to`.
 */
export function extractModule(options) {
  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const fromFile = path.resolve(cwd, options.from);
  const toFile = path.resolve(cwd, options.to);
  const reexport = Boolean(options.reexport);
  const dryRun = Boolean(options.dryRun);
  const requestedList = (Array.isArray(options.symbols) ? options.symbols : String(options.symbols ?? "").split(","))
    .map((s) => s.trim())
    .filter(Boolean);

  if (!options.from || !fs.existsSync(fromFile)) {
    throw new Error(`Source file not found: ${options.from ?? "(missing --from)"}`);
  }
  if (!options.to) {
    throw new Error("Target file is required (--to <file>).");
  }
  if (fromFile === toFile) {
    throw new Error("--from and --to must point to different files.");
  }
  if (requestedList.length === 0) {
    throw new Error("At least one symbol is required (--symbols a,b).");
  }

  const ts = loadTypeScript(path.dirname(fromFile));
  const requestedSet = new Set(requestedList);
  const { program, compilerOptions, tsconfigDir } = loadProgramForFile(ts, fromFile, options.project, [toFile]);
  const checker = program.getTypeChecker();
  const fromSf = program.getSourceFile(fromFile);
  if (!fromSf) {
    throw new Error(`TypeScript program failed to load source file: ${fromFile}`);
  }
  const fromText = fromSf.text;
  const useJsExtension = detectUseJsExtension(
    ts,
    compilerOptions,
    [fromSf, program.getSourceFile(toFile)].filter(Boolean),
  );

  // 1. Index imports and top-level declarations in `fromSf`.
  const importRecords = [];
  const importByDeclNode = new Map();
  const symbolsByName = new Map();
  const topDeclByNode = new Map();
  const localExportStmts = [];

  function ensureSymbolRecord(name) {
    let rec = symbolsByName.get(name);
    if (!rec) {
      rec = {
        name,
        statements: [],
        declNodes: [],
        isExported: false,
        hasValueDecl: false,
      };
      symbolsByName.set(name, rec);
    }
    return rec;
  }

  for (const stmt of fromSf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const rec = parseImportRecord(ts, stmt);
      importRecords.push(rec);
      if (rec.defaultBinding) {
        importByDeclNode.set(rec.defaultBinding.declNode, { rec, kind: "default", binding: rec.defaultBinding });
      }
      if (rec.namespaceBinding) {
        importByDeclNode.set(rec.namespaceBinding.declNode, { rec, kind: "namespace", binding: rec.namespaceBinding });
      }
      for (const nb of rec.namedBindings) {
        importByDeclNode.set(nb.declNode, { rec, kind: "named", binding: nb });
      }
      continue;
    }

    if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      localExportStmts.push(stmt);
      continue;
    }

    if (
      (ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)) &&
      stmt.name
    ) {
      if (hasModifier(ts, stmt, ts.SyntaxKind.DefaultKeyword) && requestedSet.has(stmt.name.text)) {
        throw new Error(`Default-exported declaration '${stmt.name.text}' is not supported by --symbols extraction.`);
      }
      const rec = ensureSymbolRecord(stmt.name.text);
      rec.statements.push(stmt);
      rec.declNodes.push(stmt);
      if (hasModifier(ts, stmt, ts.SyntaxKind.ExportKeyword)) rec.isExported = true;
      if (!ts.isInterfaceDeclaration(stmt) && !ts.isTypeAliasDeclaration(stmt)) {
        rec.hasValueDecl = true;
      }
      topDeclByNode.set(stmt, rec);
      continue;
    }

    if (ts.isVariableStatement(stmt)) {
      const decls = stmt.declarationList.declarations;
      const namesInStmt = decls.map((d) => (ts.isIdentifier(d.name) ? d.name.text : null));
      const matchedCount = namesInStmt.filter((n) => n && requestedSet.has(n)).length;
      if (matchedCount > 0) {
        if (namesInStmt.some((n) => !n)) {
          throw new Error("Destructured top-level variable declarations cannot be extracted with --symbols.");
        }
        if (matchedCount !== decls.length) {
          throw new Error(
            `Multi-declarator statement (${namesInStmt.join(", ")}) must be extracted together or split first.`,
          );
        }
      }
      for (const decl of decls) {
        if (!ts.isIdentifier(decl.name)) continue;
        const rec = ensureSymbolRecord(decl.name.text);
        if (!rec.statements.includes(stmt)) rec.statements.push(stmt);
        rec.declNodes.push(decl);
        if (hasModifier(ts, stmt, ts.SyntaxKind.ExportKeyword)) rec.isExported = true;
        rec.hasValueDecl = true;
        topDeclByNode.set(decl, rec);
      }
    }
  }

  for (const expStmt of localExportStmts) {
    for (const el of expStmt.exportClause.elements) {
      const localName = el.propertyName ? el.propertyName.text : el.name.text;
      const exportedName = el.name.text;
      const rec = symbolsByName.get(localName);
      if (rec) {
        if (localName !== exportedName && requestedSet.has(localName)) {
          throw new Error(`Aliased local export 'export { ${localName} as ${exportedName} }' is not supported.`);
        }
        rec.isExported = true;
      }
    }
  }

  const missingSymbols = requestedList.filter((name) => !symbolsByName.has(name));
  if (missingSymbols.length > 0) {
    const available = [...symbolsByName.keys()].slice(0, 30).join(", ");
    throw new Error(
      `Symbol(s) not found at top level of ${toPosix(path.relative(cwd, fromFile))}: ${missingSymbols.join(", ")}. Available: ${available}`,
    );
  }

  // 2. Partition statements and analyze references via TypeChecker.
  const movedStmtSet = new Set();
  for (const name of requestedList) {
    for (const stmt of symbolsByName.get(name).statements) {
      movedStmtSet.add(stmt);
    }
  }

  const importStmtSet = new Set(importRecords.map((r) => r.stmt));
  const localExportStmtSet = new Set(localExportStmts);
  const remainingStmts = fromSf.statements.filter(
    (s) => !movedStmtSet.has(s) && !importStmtSet.has(s) && !localExportStmtSet.has(s),
  );

  function collectReferences(statements, ownSymbolSet) {
    const usedImportDeclNodes = new Set();
    const usedTopSymbols = new Set();

    function visit(node) {
      if (ts.isIdentifier(node)) {
        const sym =
          ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
            ? checker.getShorthandAssignmentValueSymbol(node.parent)
            : checker.getSymbolAtLocation(node);
        for (const decl of sym?.declarations ?? []) {
          if (importByDeclNode.has(decl)) {
            usedImportDeclNodes.add(decl);
          }
          const topRec = topDeclByNode.get(decl);
          if (topRec && (!ownSymbolSet || !ownSymbolSet.has(topRec.name))) {
            usedTopSymbols.add(topRec.name);
          }
        }
      }
      ts.forEachChild(node, visit);
    }

    for (const stmt of statements) {
      visit(stmt);
    }
    return { usedImportDeclNodes, usedTopSymbols };
  }

  const movedOrderedStmts = fromSf.statements.filter((s) => movedStmtSet.has(s));
  const movedRefs = collectReferences(movedOrderedStmts, requestedSet);
  const remainingRefs = collectReferences(remainingStmts, null);

  // Also count remaining local `export { staySym };` clauses as using `staySym` (or imported bindings).
  for (const expStmt of localExportStmts) {
    for (const el of expStmt.exportClause.elements) {
      const localName = el.propertyName ? el.propertyName.text : el.name.text;
      if (requestedSet.has(localName)) continue;
      const sym = checker.getExportSpecifierLocalTargetSymbol(el) ?? checker.getSymbolAtLocation(el.propertyName ?? el.name);
      for (const decl of sym?.declarations ?? []) {
        if (importByDeclNode.has(decl)) remainingRefs.usedImportDeclNodes.add(decl);
      }
    }
  }

  const remainingDepsOnMoved = [...remainingRefs.usedTopSymbols].filter((name) => requestedSet.has(name));
  const movedDepsOnRemaining = [...movedRefs.usedTopSymbols].filter((name) => !requestedSet.has(name));
  const warnings = [];

  if (
    remainingDepsOnMoved.some((n) => symbolsByName.get(n)?.hasValueDecl) &&
    movedDepsOnRemaining.some((n) => symbolsByName.get(n)?.hasValueDecl)
  ) {
    warnings.push(
      `Runtime circular import between ${toPosix(path.relative(cwd, fromFile))} and ${toPosix(path.relative(cwd, toFile))} ` +
        `(${remainingDepsOnMoved.join(", ")} <-> ${movedDepsOnRemaining.join(", ")}). Consider extracting shared helpers first.`,
    );
  }

  // 3. Build destination (`--to`) content (creating new file or merging into existing `--to`).
  const existingToExists = fs.existsSync(toFile);
  const existingToSf = existingToExists
    ? program.getSourceFile(toFile) ??
      ts.createSourceFile(toFile, fs.readFileSync(toFile, "utf8"), ts.ScriptTarget.Latest, true)
    : null;

  if (existingToSf) {
    for (const stmt of existingToSf.statements) {
      const existingNames = [];
      if (
        (ts.isFunctionDeclaration(stmt) ||
          ts.isClassDeclaration(stmt) ||
          ts.isInterfaceDeclaration(stmt) ||
          ts.isTypeAliasDeclaration(stmt) ||
          ts.isEnumDeclaration(stmt)) &&
        stmt.name
      ) {
        existingNames.push(stmt.name.text);
      } else if (ts.isVariableStatement(stmt)) {
        for (const d of stmt.declarationList.declarations) {
          if (ts.isIdentifier(d.name)) existingNames.push(d.name.text);
        }
      }
      for (const en of existingNames) {
        if (requestedSet.has(en)) {
          throw new Error(`Target file ${toPosix(path.relative(cwd, toFile))} already declares '${en}'.`);
        }
      }
    }
  }

  // Gather needed imports for `--to` grouped by rewritten module specifier.
  const toImportsByModule = new Map();
  function addToImport(moduleSpec, entry) {
    let bucket = toImportsByModule.get(moduleSpec);
    if (!bucket) {
      bucket = {
        moduleSpec,
        defaultBinding: null,
        namespaceBinding: null,
        namedByKey: new Map(),
        preferClauseTypeOnly: false,
      };
      toImportsByModule.set(moduleSpec, bucket);
    }
    if (entry.preferClauseTypeOnly) bucket.preferClauseTypeOnly = true;
    if (entry.defaultBinding) {
      bucket.defaultBinding = entry.defaultBinding;
    }
    if (entry.namespaceBinding) {
      bucket.namespaceBinding = entry.namespaceBinding;
    }
    for (const nb of entry.namedBindings ?? []) {
      const key = `${nb.importedName}:${nb.localName}`;
      const prev = bucket.namedByKey.get(key);
      if (!prev) {
        bucket.namedByKey.set(key, { ...nb });
      } else if (!nb.isTypeOnly) {
        prev.isTypeOnly = false;
      }
    }
  }

  // Merge existing imports from `existingToSf` if `--to` already exists.
  const existingToImportEdits = [];
  if (existingToSf) {
    for (const stmt of existingToSf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const parsed = parseImportRecord(ts, stmt);
        if (!parsed.isSideEffect) {
          addToImport(parsed.moduleSpec, {
            defaultBinding: parsed.defaultBinding,
            namespaceBinding: parsed.namespaceBinding,
            namedBindings: parsed.namedBindings,
            preferClauseTypeOnly: parsed.clauseTypeOnly,
          });
          existingToImportEdits.push({
            start: lineStartOf(existingToSf.text, stmt.getStart(existingToSf)),
            end: expandRemovalEnd(existingToSf.text, stmt.getEnd()),
            replacement: "",
          });
        }
      } else if (
        ts.isExportDeclaration(stmt) &&
        !stmt.moduleSpecifier &&
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause) &&
        stmt.exportClause.elements.length === 0
      ) {
        // Strip placeholder `export {};` from preset empty drawers.
        existingToImportEdits.push({
          start: lineStartOf(existingToSf.text, stmt.getStart(existingToSf)),
          end: expandRemovalEnd(existingToSf.text, stmt.getEnd()),
          replacement: "",
        });
      }
    }
  }

  for (const rec of importRecords) {
    if (rec.isSideEffect) continue;
    const resolvedImport = ts.resolveModuleName(rec.moduleSpec, fromFile, compilerOptions, ts.sys);
    const resolvedImportFile = resolvedImport.resolvedModule
      ? path.resolve(resolvedImport.resolvedModule.resolvedFileName)
      : null;
    if (resolvedImportFile === toFile) {
      // `--from` was importing symbols that already live in `--to`; no self-import needed in `--to`.
      continue;
    }
    const defaultBinding =
      rec.defaultBinding && movedRefs.usedImportDeclNodes.has(rec.defaultBinding.declNode)
        ? rec.defaultBinding
        : null;
    const namespaceBinding =
      rec.namespaceBinding && movedRefs.usedImportDeclNodes.has(rec.namespaceBinding.declNode)
        ? rec.namespaceBinding
        : null;
    const namedBindings = rec.namedBindings.filter((nb) => movedRefs.usedImportDeclNodes.has(nb.declNode));
    if (!defaultBinding && !namespaceBinding && namedBindings.length === 0) continue;

    const rewrittenSpec = rewriteImportedModuleSpecifier(rec.moduleSpec, fromFile, toFile, useJsExtension);
    addToImport(rewrittenSpec, {
      defaultBinding,
      namespaceBinding,
      namedBindings,
      preferClauseTypeOnly: rec.clauseTypeOnly,
    });
  }

  if (movedDepsOnRemaining.length > 0) {
    const specToFrom = buildRelativeModuleSpecifier(toFile, fromFile, useJsExtension);
    addToImport(specToFrom, {
      namedBindings: movedDepsOnRemaining.map((name) => ({
        importedName: name,
        localName: name,
        isTypeOnly: !symbolsByName.get(name).hasValueDecl,
      })),
    });
  }

  const renderedToImports = [...toImportsByModule.values()]
    .sort((a, b) => {
      const aRel = a.moduleSpec.startsWith(".") ? 1 : 0;
      const bRel = b.moduleSpec.startsWith(".") ? 1 : 0;
      return aRel - bRel || a.moduleSpec.localeCompare(b.moduleSpec);
    })
    .map((b) =>
      renderImportLine({
        moduleSpec: b.moduleSpec,
        defaultBinding: b.defaultBinding,
        namespaceBinding: b.namespaceBinding,
        namedBindings: [...b.namedByKey.values()],
        preferClauseTypeOnly: b.preferClauseTypeOnly,
      }),
    )
    .filter(Boolean);

  const movedDeclarationBlocks = movedOrderedStmts.map((stmt) => {
    const attachStart = getAttachedLeadingStart(ts, fromText, stmt, fromSf);
    return ensureExportedStatementText(ts, fromText, stmt, fromSf, attachStart).trim();
  });

  let nextToText;
  if (!existingToSf) {
    const sections = [];
    if (renderedToImports.length > 0) sections.push(renderedToImports.join("\n"));
    sections.push(movedDeclarationBlocks.join("\n\n"));
    nextToText = `${sections.join("\n\n")}\n`;
  } else {
    const strippedBody = applyTextEdits(existingToSf.text, existingToImportEdits).trim();
    // Preserve any leading file doc comment at the very top of an existing file before imports.
    let headerComment = "";
    let restBody = strippedBody;
    const leadingComments = ts.getLeadingCommentRanges(strippedBody, 0);
    if (leadingComments && leadingComments.length > 0 && leadingComments[0].pos === 0) {
      const end = leadingComments[0].end;
      headerComment = strippedBody.slice(0, end).trim();
      restBody = strippedBody.slice(end).trim();
    }
    const sections = [];
    if (headerComment) sections.push(headerComment);
    if (renderedToImports.length > 0) sections.push(renderedToImports.join("\n"));
    if (restBody) sections.push(restBody);
    sections.push(movedDeclarationBlocks.join("\n\n"));
    nextToText = `${sections.join("\n\n")}\n`;
  }

  // 4. Build updated `--from` content.
  const fromEdits = [];

  // 4a. Prune unused imports in `--from` and optionally insert import/reexport from `--to`.
  const specFromTo = buildRelativeModuleSpecifier(fromFile, toFile, useJsExtension);
  const originallyExportedMoved = requestedList.filter((name) => symbolsByName.get(name).isExported);

  const extraLinesInFrom = [];
  if (remainingDepsOnMoved.length > 0) {
    const line = renderImportLine({
      moduleSpec: specFromTo,
      defaultBinding: null,
      namespaceBinding: null,
      namedBindings: remainingDepsOnMoved.map((name) => ({
        importedName: name,
        localName: name,
        isTypeOnly: !symbolsByName.get(name).hasValueDecl,
      })),
    });
    if (line) extraLinesInFrom.push(line);
  }
  if (reexport && originallyExportedMoved.length > 0) {
    const line = renderExportFromLine({
      moduleSpec: specFromTo,
      namedSpecs: originallyExportedMoved.map((name) => ({
        localName: name,
        exportedName: name,
        isTypeOnly: !symbolsByName.get(name).hasValueDecl,
      })),
    });
    if (line) extraLinesInFrom.push(line);
  }

  for (const rec of importRecords) {
    if (rec.isSideEffect) continue;
    const defaultBinding =
      rec.defaultBinding && remainingRefs.usedImportDeclNodes.has(rec.defaultBinding.declNode)
        ? rec.defaultBinding
        : null;
    const namespaceBinding =
      rec.namespaceBinding && remainingRefs.usedImportDeclNodes.has(rec.namespaceBinding.declNode)
        ? rec.namespaceBinding
        : null;
    const namedBindings = rec.namedBindings.filter((nb) => remainingRefs.usedImportDeclNodes.has(nb.declNode));

    const totalBefore =
      (rec.defaultBinding ? 1 : 0) + (rec.namespaceBinding ? 1 : 0) + rec.namedBindings.length;
    const totalAfter =
      (defaultBinding ? 1 : 0) + (namespaceBinding ? 1 : 0) + namedBindings.length;

    if (totalAfter === totalBefore) continue;
    if (totalAfter === 0) {
      fromEdits.push({
        start: lineStartOf(fromText, rec.stmt.getStart(fromSf)),
        end: singleLineRemovalEnd(fromText, rec.stmt.getEnd()),
        replacement: "",
      });
    } else {
      const rewritten = renderImportLine({
        moduleSpec: rec.moduleSpec,
        defaultBinding,
        namespaceBinding,
        namedBindings,
        preferClauseTypeOnly: rec.clauseTypeOnly,
      });
      fromEdits.push({
        start: rec.stmt.getStart(fromSf),
        end: rec.stmt.getEnd(),
        replacement: rewritten,
      });
    }
  }

  // 4b. Auto-export any remaining declaration in `--from` now needed by `--to`.
  for (const depName of movedDepsOnRemaining) {
    const depRec = symbolsByName.get(depName);
    if (!depRec || depRec.isExported) continue;
    for (const stmt of depRec.statements) {
      if (!hasModifier(ts, stmt, ts.SyntaxKind.ExportKeyword)) {
        fromEdits.push({
          start: stmt.getStart(fromSf),
          end: stmt.getStart(fromSf),
          replacement: "export ",
        });
      }
    }
    warnings.push(
      `Exported remaining symbol '${depName}' in ${toPosix(path.relative(cwd, fromFile))} because moved symbols depend on it.`,
    );
  }

  // 4c. Remove moved declaration statements (including attached doc comments) from `--from`.
  for (const stmt of movedOrderedStmts) {
    const start = getAttachedLeadingStart(ts, fromText, stmt, fromSf);
    const end = expandRemovalEnd(fromText, stmt.getEnd());
    fromEdits.push({ start, end, replacement: "" });
  }

  // 4d. Update standalone `export { ... };` clauses in `--from` if any referenced moved symbols.
  for (const expStmt of localExportStmts) {
    const kept = expStmt.exportClause.elements.filter((el) => {
      const localName = el.propertyName ? el.propertyName.text : el.name.text;
      return !requestedSet.has(localName);
    });
    if (kept.length === expStmt.exportClause.elements.length) continue;
    if (kept.length === 0) {
      fromEdits.push({
        start: lineStartOf(fromText, expStmt.getStart(fromSf)),
        end: expandRemovalEnd(fromText, expStmt.getEnd()),
        replacement: "",
      });
    } else {
      const specs = kept.map((el) => el.getText(fromSf)).join(", ");
      fromEdits.push({
        start: expStmt.getStart(fromSf),
        end: expStmt.getEnd(),
        replacement: `${expStmt.isTypeOnly ? "export type" : "export"} { ${specs} };`,
      });
    }
  }

  // 4e. Insert new import / reexport lines in `--from` right after the last import (or after file header doc).
  if (extraLinesInFrom.length > 0) {
    if (importRecords.length > 0) {
      const lastImp = importRecords[importRecords.length - 1].stmt;
      const insertPos = singleLineRemovalEnd(fromText, lastImp.getEnd());
      fromEdits.push({
        start: insertPos,
        end: insertPos,
        replacement: `${extraLinesInFrom.join("\n")}\n`,
      });
    } else {
      const firstStmtStart = fromSf.statements[0]?.getStart(fromSf) ?? 0;
      fromEdits.push({
        start: firstStmtStart,
        end: firstStmtStart,
        replacement: `${extraLinesInFrom.join("\n")}\n\n`,
      });
    }
  }

  const nextFromText = applyTextEdits(fromText, fromEdits).replace(/\n{3,}/gu, "\n\n");

  // 5. Update references across same-project files when not keeping facade `--reexport`.
  const updatedCallerFiles = [];
  const callerWrites = [];
  const originallyExportedSet = new Set(originallyExportedMoved);

  if (!reexport && originallyExportedSet.size > 0) {
    for (const sf of program.getSourceFiles()) {
      if (sf.isDeclarationFile) continue;
      const sfPath = path.resolve(sf.fileName);
      if (sfPath === fromFile || sfPath === toFile) continue;
      if (sfPath.includes(`${path.sep}node_modules${path.sep}`)) continue;

      const sfEdits = [];
      for (const stmt of sf.statements) {
        const isImp = ts.isImportDeclaration(stmt);
        const isExp = ts.isExportDeclaration(stmt);
        if ((!isImp && !isExp) || !stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) {
          continue;
        }
        const origSpec = stmt.moduleSpecifier.text;
        const resolved = ts.resolveModuleName(origSpec, sfPath, compilerOptions, ts.sys);
        const resolvedFile = resolved.resolvedModule ? path.resolve(resolved.resolvedModule.resolvedFileName) : null;
        if (resolvedFile !== fromFile) continue;

        const targetSpec = buildCallerToTargetSpecifier(
          origSpec,
          sfPath,
          toFile,
          tsconfigDir,
          compilerOptions,
          useJsExtension,
        );

        if (isImp) {
          const parsed = parseImportRecord(ts, stmt);
          if (parsed.namespaceBinding) {
            warnings.push(
              `Namespace import '* as ${parsed.namespaceBinding.localName}' in ${toPosix(path.relative(cwd, sfPath))} ` +
                `points to ${toPosix(path.relative(cwd, fromFile))}; verify member accesses manually or pass --reexport.`,
            );
            continue;
          }
          const moveSpecs = parsed.namedBindings.filter((nb) => originallyExportedSet.has(nb.importedName));
          if (moveSpecs.length === 0) continue;
          const staySpecs = parsed.namedBindings.filter((nb) => !originallyExportedSet.has(nb.importedName));

          const lines = [];
          if (parsed.defaultBinding || staySpecs.length > 0) {
            lines.push(
              renderImportLine({
                moduleSpec: origSpec,
                defaultBinding: parsed.defaultBinding,
                namespaceBinding: null,
                namedBindings: staySpecs,
                preferClauseTypeOnly: parsed.clauseTypeOnly,
              }),
            );
          }
          lines.push(
            renderImportLine({
              moduleSpec: targetSpec,
              defaultBinding: null,
              namespaceBinding: null,
              namedBindings: moveSpecs,
              preferClauseTypeOnly: parsed.clauseTypeOnly,
            }),
          );
          sfEdits.push({
            start: stmt.getStart(sf),
            end: stmt.getEnd(),
            replacement: lines.filter(Boolean).join("\n"),
          });
        } else if (isExp && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
          const clauseTypeOnly = Boolean(stmt.isTypeOnly);
          const allSpecs = stmt.exportClause.elements.map((el) => ({
            localName: el.propertyName ? el.propertyName.text : el.name.text,
            exportedName: el.name.text,
            isTypeOnly: clauseTypeOnly || Boolean(el.isTypeOnly),
          }));
          const moveSpecs = allSpecs.filter((s) => originallyExportedSet.has(s.localName));
          if (moveSpecs.length === 0) continue;
          const staySpecs = allSpecs.filter((s) => !originallyExportedSet.has(s.localName));

          const lines = [];
          if (staySpecs.length > 0) {
            lines.push(renderExportFromLine({ moduleSpec: origSpec, namedSpecs: staySpecs, clauseTypeOnly }));
          }
          lines.push(renderExportFromLine({ moduleSpec: targetSpec, namedSpecs: moveSpecs, clauseTypeOnly }));
          sfEdits.push({
            start: stmt.getStart(sf),
            end: stmt.getEnd(),
            replacement: lines.filter(Boolean).join("\n"),
          });
        }
      }

      if (sfEdits.length > 0) {
        const nextSfText = applyTextEdits(sf.text, sfEdits);
        callerWrites.push({ filePath: sfPath, content: nextSfText });
        updatedCallerFiles.push(sfPath);
      }
    }
  }

  const countLines = (s) => (s.length === 0 ? 0 : s.split("\n").length - (s.endsWith("\n") ? 1 : 0));
  const fromLinesBefore = countLines(fromText);
  const fromLinesAfter = countLines(nextFromText);
  const toLinesBefore = existingToSf ? countLines(existingToSf.text) : 0;
  const toLinesAfter = countLines(nextToText);

  if (!dryRun) {
    fs.mkdirSync(path.dirname(toFile), { recursive: true });
    fs.writeFileSync(toFile, nextToText, "utf8");
    fs.writeFileSync(fromFile, nextFromText, "utf8");
    for (const w of callerWrites) {
      fs.writeFileSync(w.filePath, w.content, "utf8");
    }
  }

  return {
    fromFile,
    toFile,
    movedSymbols: requestedList,
    updatedCallerFiles,
    warnings,
    dryRun,
    stats: {
      fromLinesBefore,
      fromLinesAfter,
      fromLineDelta: fromLinesAfter - fromLinesBefore,
      toLinesBefore,
      toLinesAfter,
      toLineDelta: toLinesAfter - toLinesBefore,
    },
  };
}

function parseCliArgs(argv) {
  const opts = {
    from: null,
    to: null,
    symbols: [],
    reexport: false,
    dryRun: false,
    project: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--from") {
      opts.from = argv[++i];
    } else if (arg.startsWith("--from=")) {
      opts.from = arg.slice("--from=".length);
    } else if (arg === "--to") {
      opts.to = argv[++i];
    } else if (arg.startsWith("--to=")) {
      opts.to = arg.slice("--to=".length);
    } else if (arg === "--symbols") {
      const raw = argv[++i] ?? "";
      opts.symbols.push(...raw.split(",").map((s) => s.trim()).filter(Boolean));
    } else if (arg.startsWith("--symbols=")) {
      opts.symbols.push(
        ...arg
          .slice("--symbols=".length)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (arg === "--reexport") {
      opts.reexport = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--project") {
      opts.project = argv[++i];
    } else if (arg.startsWith("--project=")) {
      opts.project = arg.slice("--project=".length);
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  return opts;
}

function printUsage() {
  console.log(`Usage:
  node scripts/extract-module.mjs --from <file> --symbols <a,b> --to <file> [options]

Options:
  --from <file>        Source TypeScript module (.ts, .tsx, .mts, .cts)
  --symbols <a,b,...>  Comma-separated top-level declarations to move
  --to <file>          Destination TypeScript module (created or merged)
  --reexport           Re-export previously exported symbols from --from instead of rewriting external callers
  --project <path>     Explicit tsconfig.json path (auto-detected from --from by default)
  --dry-run            Compute and report line deltas without modifying files
  -h, --help           Show this help message`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      printUsage();
      process.exit(0);
    }
    const res = extractModule(opts);
    const relFrom = toPosix(path.relative(process.cwd(), res.fromFile));
    const relTo = toPosix(path.relative(process.cwd(), res.toFile));
    const prefix = res.dryRun ? "[dry-run] " : "";
    console.log(
      `${prefix}Moved ${res.movedSymbols.length} symbol(s) (${res.movedSymbols.join(", ")})\n` +
        `  from: ${relFrom} (${res.stats.fromLinesBefore} -> ${res.stats.fromLinesAfter}, ${res.stats.fromLineDelta})\n` +
        `  to:   ${relTo} (${res.stats.toLinesBefore} -> ${res.stats.toLinesAfter}, +${res.stats.toLineDelta})`,
    );
    if (res.updatedCallerFiles.length > 0) {
      console.log(
        `  updated references (${res.updatedCallerFiles.length}): ${res.updatedCallerFiles
          .map((f) => toPosix(path.relative(process.cwd(), f)))
          .join(", ")}`,
      );
    }
    for (const w of res.warnings) {
      console.warn(`Warning: ${w}`);
    }
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
