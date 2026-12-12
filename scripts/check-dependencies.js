const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const REPO_ROOT = path.resolve(__dirname, '..');
const SRC_ROOT = path.join(REPO_ROOT, 'src');

const ANALYTICAL_PREFIXES = [
  'src/services/coaching-',
  'src/services/timeline-coaching-',
  'src/services/core-coaching-',
  'src/services/match-context-coaching-',
  'src/services/telemetry-',
];

const ANALYTICAL_EXACT_FILES = new Set([
  'src/services/player-state-projector.service.ts',
  'src/services/encounter-segmenter.service.ts',
  'src/services/match-interpreter.service.ts',
  'src/services/match-analysis.service.ts',
  'src/services/match-processing.service.ts',
  'src/services/player-stats.service.ts',
]);

const PRESENTATION_FILE = 'src/services/match-presentation.service.ts';

const PRESENTATION_FORBIDDEN_SERVICES = new Set([
  'src/services/player-stats.service',
  'src/services/telemetry-processor.service',
  'src/services/coaching-pipeline.service',
  'src/services/match-analysis.service',
]);

function toPosix(filePath) {
  return filePath.split(path.sep).join('/');
}

function toRepoRelative(absPath) {
  return toPosix(path.relative(REPO_ROOT, absPath));
}

function collectTsFiles(dirPath) {
  const results = [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function isImportDeclarationTypeOnly(node) {
  const clause = node.importClause;
  if (!clause) {
    return false;
  }
  if (clause.isTypeOnly) {
    return true;
  }
  if (
    !clause.name &&
    clause.namedBindings &&
    ts.isNamedImports(clause.namedBindings) &&
    clause.namedBindings.elements.length > 0 &&
    clause.namedBindings.elements.every((element) => element.isTypeOnly)
  ) {
    return true;
  }
  return false;
}

function isExportDeclarationTypeOnly(node) {
  if (node.isTypeOnly) {
    return true;
  }
  if (
    node.exportClause &&
    ts.isNamedExports(node.exportClause) &&
    node.exportClause.elements.length > 0 &&
    node.exportClause.elements.every((element) => element.isTypeOnly)
  ) {
    return true;
  }
  return false;
}

function extractImports(absFilePath) {
  const content = fs.readFileSync(absFilePath, 'utf8');
  const sourceFile = ts.createSourceFile(absFilePath, content, ts.ScriptTarget.Latest, true);
  const imports = [];

  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      imports.push({
        specifier: node.moduleSpecifier.text,
        isTypeOnly: isImportDeclarationTypeOnly(node),
      });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      imports.push({
        specifier: node.moduleSpecifier.text,
        isTypeOnly: isExportDeclarationTypeOnly(node),
      });
    } else if (ts.isCallExpression(node) && node.arguments.length === 1) {
      const firstArg = node.arguments[0];
      if (ts.isStringLiteralLike(firstArg)) {
        const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
        const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
        if (isRequire || isDynamicImport) {
          imports.push({
            specifier: firstArg.text,
            isTypeOnly: false,
          });
        }
      }
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      imports.push({
        specifier: node.argument.literal.text,
        isTypeOnly: true,
      });
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return imports;
}

function resolveImportTarget(fromAbsPath, specifier) {
  if (!specifier.startsWith('.')) {
    return {
      isRelative: false,
      target: specifier,
    };
  }

  const basePath = path.resolve(path.dirname(fromAbsPath), specifier);
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.d.ts`,
    `${basePath}.js`,
    `${basePath}.json`,
    path.join(basePath, 'index.ts'),
    path.join(basePath, 'index.d.ts'),
    path.join(basePath, 'index.js'),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return {
        isRelative: true,
        target: toRepoRelative(candidate),
      };
    }
  }

  return {
    isRelative: true,
    target: toRepoRelative(basePath),
  };
}

function isAnalyticalFile(relPath) {
  if (ANALYTICAL_EXACT_FILES.has(relPath)) {
    return true;
  }
  return ANALYTICAL_PREFIXES.some((prefix) => relPath.startsWith(prefix));
}

function isPrismaImport(resolved) {
  if (!resolved.isRelative) {
    return resolved.target === '@prisma' || resolved.target.startsWith('@prisma/');
  }

  return (
    resolved.target === 'generated/prisma' ||
    resolved.target.startsWith('generated/prisma/') ||
    resolved.target === 'src/data/prisma.client.ts' ||
    resolved.target === 'src/data/prisma.client'
  );
}

function canonicalizeCycle(cycleNodes) {
  const ring = cycleNodes.slice(0, -1);
  let minIdx = 0;
  for (let i = 1; i < ring.length; i += 1) {
    if (ring[i] < ring[minIdx]) {
      minIdx = i;
    }
  }
  const rotated = [...ring.slice(minIdx), ...ring.slice(0, minIdx)];
  rotated.push(rotated[0]);
  return rotated.join(' -> ');
}

function findRuntimeCycles(runtimeGraph) {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;

  const color = new Map();
  const stack = [];
  const seenCycles = new Set();

  for (const node of runtimeGraph.keys()) {
    color.set(node, WHITE);
  }

  function dfs(node) {
    color.set(node, GRAY);
    stack.push(node);

    const neighbors = runtimeGraph.get(node) || [];
    for (const neighbor of neighbors) {
      const neighborColor = color.get(neighbor);
      if (neighborColor === GRAY) {
        const startIdx = stack.indexOf(neighbor);
        const cyclePath = [...stack.slice(startIdx), neighbor];
        seenCycles.add(canonicalizeCycle(cyclePath));
      } else if (neighborColor === WHITE) {
        dfs(neighbor);
      }
    }

    stack.pop();
    color.set(node, BLACK);
  }

  const sortedNodes = [...runtimeGraph.keys()].sort();
  for (const node of sortedNodes) {
    if (color.get(node) === WHITE) {
      dfs(node);
    }
  }

  return [...seenCycles].sort();
}

function checkDependencies() {
  const absFiles = collectTsFiles(SRC_ROOT);
  const srcFileSet = new Set(absFiles.map(toRepoRelative));
  const runtimeGraph = new Map();
  const violations = [];

  for (const relPath of srcFileSet) {
    runtimeGraph.set(relPath, []);
  }

  for (const absFilePath of absFiles) {
    const relPath = toRepoRelative(absFilePath);
    const imports = extractImports(absFilePath);

    for (const entry of imports) {
      const resolved = resolveImportTarget(absFilePath, entry.specifier);

      // Check 1 graph edge: runtime imports within src/
      if (!entry.isTypeOnly && resolved.isRelative && srcFileSet.has(resolved.target)) {
        const edges = runtimeGraph.get(relPath);
        if (!edges.includes(resolved.target)) {
          edges.push(resolved.target);
        }
      }

      // Check 2: Analytical/coaching modules must not import discord.js, discord-bot.service, or match-presentation.service
      if (isAnalyticalFile(relPath)) {
        const isForbiddenDiscord =
          (!resolved.isRelative &&
            (resolved.target === 'discord.js' || resolved.target.startsWith('discord.js/'))) ||
          (resolved.isRelative &&
            (resolved.target === 'src/services/discord-bot.service.ts' ||
              resolved.target === 'src/services/discord-bot.service' ||
              resolved.target === PRESENTATION_FILE ||
              resolved.target === 'src/services/match-presentation.service'));

        if (isForbiddenDiscord) {
          violations.push(
            `[analytical-boundary] ${relPath} must not import "${entry.specifier}" (${resolved.target})`
          );
        }
      }

      // Check 3: Presentation must not import src/data/*, generated/prisma, or analytical/data services
      if (relPath === PRESENTATION_FILE) {
        const normalizedTarget = resolved.target.replace(/\.ts$/, '');
        const isForbiddenPresentationImport =
          (resolved.isRelative && resolved.target.startsWith('src/data/')) ||
          isPrismaImport(resolved) ||
          (resolved.isRelative && PRESENTATION_FORBIDDEN_SERVICES.has(normalizedTarget));

        if (isForbiddenPresentationImport) {
          violations.push(
            `[presentation-boundary] ${relPath} must not import "${entry.specifier}" (${resolved.target})`
          );
        }
      }

      // Check 4: Prisma client only allowed inside src/data/ and src/app.ts
      const isPrismaAllowed = relPath === 'src/app.ts' || relPath.startsWith('src/data/');
      if (!isPrismaAllowed && isPrismaImport(resolved)) {
        violations.push(
          `[prisma-boundary] ${relPath} must not import Prisma ("${entry.specifier}") outside src/data/ and src/app.ts`
        );
      }
    }
  }

  for (const edges of runtimeGraph.values()) {
    edges.sort();
  }

  const cycles = findRuntimeCycles(runtimeGraph);
  for (const cycle of cycles) {
    violations.push(`[runtime-cycle] ${cycle}`);
  }

  return {
    scannedFiles: absFiles.length,
    violations,
  };
}

if (require.main === module) {
  const { scannedFiles, violations } = checkDependencies();
  if (violations.length > 0) {
    console.error(
      `Dependency boundary check failed with ${violations.length} violation(s) across ${scannedFiles} file(s):`
    );
    for (const violation of violations) {
      console.error(`  - ${violation}`);
    }
    process.exit(1);
  }

  console.log(
    `Dependency boundary check passed (${scannedFiles} file(s) scanned, 0 cycles, 0 boundary violations).`
  );
  process.exit(0);
}

module.exports = {
  checkDependencies,
};
