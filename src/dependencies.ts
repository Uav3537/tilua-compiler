/**
 * Which file imports what from which.
 *
 * `bundle` finds the modules of a build with this walk, and
 * `analyzeDependencies` hands the same walk out without building anything, so
 * the two cannot disagree. It needs the files parsed and their scopes, and no
 * types: whether an import is only of types is whether anything reads the
 * name as a value.
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import {
    parse, parseWithRecovery, analyzeScopes, importExpressions, resolveModulePath, resolveTypeLibraries, libraryModuleIndex,
    nodeHost, directivesOf, ParseError, LexError,
    type ConfigProblem, type Directives, type Identifier, type Program, type ScopeAnalysis, type StringLiteral, type TiluaConfig,
} from "@tilua/parser"
import { resolveConfig, type ConfigInput } from "./config.js"
import type { BundleDiagnostic } from "./bundle.js"

export interface DependencyOptions {
    /** The file to start from. Without one, every `.tilua` file under the
     *  config's `rootDir` is an entry. */
    readonly entry?: string
    /** A `tilua.config.json` path or contents. Default: the nearest config above the entry. */
    readonly config?: ConfigInput
    /** The project folder, which modules are named from. Default: the config
     *  file's folder, or else the entry's. */
    readonly root?: string
    /** Include what is imported only as a type, marked `typeOnly`, and the
     *  modules reached only that way. Without it, only what is needed when
     *  the program runs. Default: false. */
    readonly includeTypeImports?: boolean
}

export interface DependencyGraph {
    /** The files it starts from, as absolute paths. */
    readonly entries: readonly string[]
    /** Every module reached, by its file's absolute path. */
    readonly modules: ReadonlyMap<string, ModuleDependencies>
}

export interface DependencyAnalysis extends DependencyGraph {
    /** Config problems, and files that could not be read or parsed. A file
     *  with a syntax error is still in the graph, with the imports that could
     *  be read. An import that names nothing is not here: its `status` says so. */
    readonly diagnostics: readonly BundleDiagnostic[]
}

export interface ModuleDependencies {
    /** Absolute path. */
    readonly file: string
    /** The path from the project folder, without `.tilua`, as in `BundleResult.modules`. */
    readonly name: string
    /** One for each import written: the statements in order, then each `import()`. */
    readonly dependencies: readonly Dependency[]
}

export interface Dependency {
    /** As written: `"@shared/util"`. */
    readonly specifier: string
    /** `import ... from`, `export ... from`, or `import()`. */
    readonly kind: "import" | "export" | "dynamic"
    /** `"library"` is a type library that is a module (`import { z } from
     *  "zod"`), which has no file in the project. */
    readonly status: "resolved" | "library" | "unresolved"
    /** The file it names, as an absolute path, when it is resolved. */
    readonly target?: string
    /** Nothing is loaded for it at runtime: it is an `import type` or an
     *  `export type`, or no name it imports is read as a value. */
    readonly typeOnly: boolean
    /** What it takes from the module. Empty for `import "./setup"`, which
     *  only runs it. */
    readonly names: readonly ImportedName[]
    /** Where the specifier is written. */
    readonly line: number
    readonly column: number
}

export interface ImportedName {
    /** The name the module exports it as; `"default"`, or `"*"` for all of them. */
    readonly name: string
    /** The name it has in this file — or, for `export ... from`, the name it
     *  is exported again as. Absent for `export *` and `import()`. */
    readonly as?: string
    /** It is never read as a value here. A name in `export { a } from` counts
     *  as a value unless that is `export type`, as it does in the build. */
    readonly typeOnly: boolean
    readonly line: number
    readonly column: number
}

/** What imports what, without type checking or compiling anything. */
export function analyzeDependencies(options: DependencyOptions): DependencyAnalysis {
    const { config, problems, root, entry } = projectOf(options)
    const diagnostics = problems.map(configDiagnostic)
    const entries = entry !== undefined ? [entry] : tiluaFiles(resolve(config?.rootDir ?? root))
    const walked = walkProject(entries, { config, root, includeTypeImports: options.includeTypeImports ?? false })
    for (const { problem } of walked.files.values()) if (problem) diagnostics.push(problem)
    return { ...walked.graph, diagnostics }
}

export interface Project {
    readonly config?: TiluaConfig
    readonly problems: readonly ConfigProblem[]
    /** The folder modules are named from. */
    readonly root: string
    readonly entry?: string
    /** The entry, or where a config would be: the file the config was looked for from. */
    readonly from: string
}

/** The project a build or an analysis is of. */
export function projectOf(
    options: { readonly entry?: string; readonly config?: ConfigInput; readonly root?: string },
    /** Without an entry, the folder whose config applies, before `root`. */
    folder?: string,
): Project {
    const entry = options.entry !== undefined ? resolve(options.entry) : undefined
    // Without an entry, the config is the one above the folder the build
    // runs in (or `root`): a config there is what the files are under.
    const from = entry ?? resolve(folder ?? options.root ?? process.cwd(), "tilua.config.json")
    const inline = options.config !== undefined && typeof options.config !== "string"
    const { config, problems } = resolveConfig(options.config, from, options.root ?? (inline ? dirname(from) : process.cwd()))
    return { config, problems, root: resolve(options.root ?? config?.directory ?? dirname(from)), entry, from }
}

export function configDiagnostic(p: ConfigProblem): BundleDiagnostic {
    return { file: p.file, message: p.message, line: p.line ?? 1, column: p.column ?? 1, category: "config" }
}

/** A file the walk reached. */
export interface WalkedFile extends ParsedFile {
    readonly file: string
    readonly name: string
    /** Absent when the file could not be read. */
    readonly scopes?: ScopeAnalysis
    /** Reached only through a definitions file, or one itself: read for its
     *  types, and never part of a build. */
    readonly declaration: boolean
}

export function walkProject(
    entries: readonly string[],
    options: { readonly config?: TiluaConfig; readonly root: string; readonly includeTypeImports: boolean },
): { files: Map<string, WalkedFile>; graph: DependencyGraph } {
    const { config, root } = options
    const files = new Map<string, WalkedFile>()
    const found = new Map<string, { site: ImportSite; target?: string }[]>()
    // Definitions files wait until everything reached without one is known:
    // the rest, in this order, are the modules of a build.
    const queue = [...entries]
    const definitions: string[] = []
    const visit = (file: string, declaration: boolean): void => {
        const parsed = parseFile(file)
        const { program } = parsed
        const scopes = program && analyzeScopes(program, { noLib: config?.noLib })
        const name = relative(root, file).replace(/\\/g, "/").replace(/\.tilua$/, "")
        files.set(file, { ...parsed, file, name, scopes, declaration })
        const imports = (program ? importSites(program, parsed.problem ? undefined : scopes) : [])
            .filter(site => options.includeTypeImports || !site.typeOnly)
            .map(site => ({
                site: options.includeTypeImports ? site : { ...site, names: site.names.filter(n => !n.typeOnly) },
                target: resolveModulePath(file, site.specifier, config),
            }))
        found.set(file, imports)
        for (const { target } of imports) {
            if (target !== undefined) (declaration || target.endsWith(".d.tilua") ? definitions : queue).push(target)
        }
    }
    for (const [pending, declaration] of [[queue, false], [definitions, true]] as const) {
        // `visit` adds to the list being read.
        for (const file of pending) if (!files.has(file)) visit(file, declaration)
    }

    const bare = new Set([...found.values()].flat()
        .filter(({ site, target }) => target === undefined && !/^\.\.?\//.test(site.specifier))
        .map(({ site }) => site.specifier))
    const libraries = config && bare.size ? libraryModuleIndex(resolveTypeLibraries(config, nodeHost, bare)) : undefined

    const modules = new Map<string, ModuleDependencies>()
    for (const { file, name } of files.values()) {
        modules.set(file, {
            file, name,
            dependencies: found.get(file)!.map(({ site, target }): Dependency => ({
                specifier: site.specifier,
                kind: site.kind,
                status: target !== undefined ? "resolved" : libraries?.has(site.specifier) ? "library" : "unresolved",
                ...(target !== undefined && { target }),
                typeOnly: site.typeOnly,
                names: site.names,
                line: site.line,
                column: site.column,
            })),
        })
    }
    return { files, graph: { entries: [...entries], modules } }
}

type ImportSite = Omit<Dependency, "status" | "target">

/** Every module a file names, and what it takes from each. Without `scopes`,
 *  only what is written `import type` or `export type` is `typeOnly`: in a
 *  file that did not parse, what reads a name may be what is missing. */
function importSites(program: Program, scopes: ScopeAnalysis | undefined): ImportSite[] {
    const sites: ImportSite[] = []
    const at = (node: { line: { start: number }; column: { start: number } }) => ({ line: node.line.start, column: node.column.start })
    const add = (kind: Dependency["kind"], source: StringLiteral, typeOnly: boolean, names: ImportedName[]): void => {
        sites.push({ specifier: source.value, kind, typeOnly, names, ...at(source) })
    }
    const read = new Set<object>()
    for (const binding of scopes?.bindings.values() ?? []) {
        if (binding.declarationNode && binding.references.length) read.add(binding.declarationNode)
    }
    for (const statement of program.body.statements) {
        if (statement.type === "ImportStatement") {
            const name = (imported: string, node: Identifier, local: Identifier): ImportedName => ({
                name: imported, as: local.name,
                typeOnly: statement.isTypeOnly === true || (scopes !== undefined && !read.has(local)),
                ...at(node),
            })
            const { defaultImport, namespaceImport } = statement
            const names = [
                ...(defaultImport ? [name("default", defaultImport, defaultImport)] : []),
                ...(namespaceImport ? [name("*", namespaceImport, namespaceImport)] : []),
                ...statement.specifiers.map(s => name(s.imported.name, s.imported, s.local)),
            ]
            add("import", statement.source, statement.isTypeOnly === true || (names.length > 0 && names.every(n => n.typeOnly)), names)
        } else if (statement.type === "ExportNamedStatement" && statement.source) {
            const typeOnly = statement.typeOnly === true
            add("export", statement.source, typeOnly, statement.specifiers.map(s => ({
                name: s.local.name, as: s.exported.name, typeOnly, ...at(s.local),
            })))
        } else if (statement.type === "ExportAllStatement") {
            add("export", statement.source, false, [{ name: "*", typeOnly: false, ...at(statement) }])
        }
    }
    for (const node of importExpressions(program)) {
        if (node.source.type === "StringLiteral") add("dynamic", node.source, false, [{ name: "*", typeOnly: false, ...at(node) }])
    }
    return sites
}

/** Every module a file names, types included, in the order `Dependency`s are. */
export function specifiersOf(program: Program): string[] {
    return importSites(program, undefined).map(site => site.specifier)
}

/** Every `.tilua` file under `folder` — not a definitions file, and nothing
 *  under `node_modules` or a hidden folder — in path order. */
export function tiluaFiles(folder: string): string[] {
    const found: string[] = []
    const walk = (at: string): void => {
        let entries
        try {
            entries = readdirSync(at, { withFileTypes: true })
        } catch {
            return
        }
        for (const item of entries) {
            if (item.name.startsWith(".")) continue
            const path = join(at, item.name)
            if (item.isDirectory()) {
                if (item.name !== "node_modules") walk(path)
            } else if (item.name.endsWith(".tilua") && !item.name.endsWith(".d.tilua")) {
                found.push(path)
            }
        }
    }
    walk(folder)
    return found.sort()
}

/** A file's size and when it was last written — what says whether anything
 *  remembered about it still holds. An unreadable file has no stamp, and
 *  nothing about it is kept. */
export function stampOf(file: string): string | undefined {
    try {
        const at = statSync(file)
        return `${at.size}:${at.mtimeMs}`
    } catch {
        return undefined
    }
}

interface ParsedFile {
    /** With a syntax error, what could be read around it. Absent when the
     *  file could not be read. */
    readonly program?: Program
    readonly text: string
    readonly directives?: Directives
    /** Why it cannot be built. */
    readonly problem?: BundleDiagnostic
}

/** Files parsed in this process, by what they were when they were read. A
 *  build that runs again — a watch, or several entry points over one project
 *  — reads each file once. */
const parsedFiles = new Map<string, { stamp: string; parsed: ParsedFile }>()

function parseFile(file: string): ParsedFile {
    const stamp = stampOf(file)
    const cached = stamp !== undefined ? parsedFiles.get(file) : undefined
    if (cached && cached.stamp === stamp) return cached.parsed
    let text: string
    try {
        text = readFileSync(file, "utf8")
    } catch {
        return { text: "", problem: { file, message: "Cannot read file", line: 1, column: 1, category: "module" } }
    }
    try {
        const parsed: ParsedFile = { program: parse(text), text, directives: directivesOf(text) }
        if (stamp !== undefined) parsedFiles.set(file, { stamp, parsed })
        return parsed
    } catch (error) {
        if (error instanceof ParseError || error instanceof LexError) {
            const { line, column } = error as unknown as { line: number; column: number }
            return { program: parseWithRecovery(text).program, text, problem: { file, message: error.message, line, column, category: "syntax" } }
        }
        throw error
    }
}
