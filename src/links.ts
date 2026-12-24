/**
 * What the modules of a build load of each other through Luau: a tilua module
 * that imports a `.luau`, one that calls `require`, and what a Luau module
 * requires in turn.
 *
 * The walk of imports (dependencies.ts) knows none of the last two: a
 * `require` is no import, and with `"output": "files"` it is compiled as it is
 * written. They matter for the types, for what a build may keep of the last
 * one, and because Luau's own `require` refuses the circles that tilua's modules
 * may form. A build from an entry also puts what they load in the bundle, and
 * finds it with `walkLinked`.
 */
import { relative, resolve } from "node:path"
import { isLuauFile, luauRequires, pathKey, tiluaRequires, walk, type LuauRequires, type TiluaRequires } from "@tilua/luau-interop"
import { getBinding, nodeHost, type CallExpression, type Expression, type Program, type ScopeAnalysis, type TiluaConfig } from "@tilua/parser"
import {
    analyzeScopes as analyzeLuauScopes, getBinding as getLuauBinding, parseWithRecovery as parseLuau,
    type CallExpression as LuauCall, type Identifier as LuauIdentifier, type ParseError, type Program as LuauProgram,
} from "luau-parser"
import { hashOf } from "./cache.js"
import { walkProject, type Dependency, type DependencyGraph, type ImportSite, type ModuleDependencies, type ModuleResolver, type WalkedFile, type WalkOptions } from "./dependencies.js"

/** A tilua module of the build. */
export interface LinkedModule {
    readonly file: string
    readonly text: string
    readonly program: () => Program
    readonly scopes: () => ScopeAnalysis
    readonly sites: readonly ImportSite[]
}

interface Link {
    readonly target: string
    /** It is Luau's own `require` that loads it, at the latest. */
    readonly byRequire: boolean
    /** It is loaded when the module runs, and not by a function called later,
     *  or for its types alone. */
    readonly atLoad: boolean
    readonly typeOnly?: boolean
    /** The module it loads is the game's own, and no part of a bundle. */
    readonly left?: boolean
    readonly line: number
    readonly column: number
}

export interface Circle {
    readonly file: string
    readonly line: number
    readonly column: number
    /** The modules, the first of them again at the end. */
    readonly files: readonly string[]
}

/** A `require` as a bundle sees it. */
export interface Required {
    /** The path it is given, or the instance as it is written. */
    readonly specifier: string
    /** Whether `specifier` is a path. */
    readonly byPath: boolean
    /** The file it loads, if one was found. */
    readonly target?: string
    /** Left as it is written: the module it loads is the game's own. */
    readonly left: boolean
    readonly line: number
    readonly column: number
}

/** A Luau module, read. */
export interface LuauSource {
    readonly program: LuauProgram
    readonly errors: readonly ParseError[]
    readonly requires: LuauRequires
    /** The calls of `require`, but for those of a local of that name. */
    readonly calls: readonly LuauCall[]
}

const NOTHING: readonly Link[] = []

export class Links {
    private readonly byKey: ReadonlyMap<string, LinkedModule>
    private readonly found = new Map<string, readonly Link[]>()
    private readonly texts = new Map<string, string | undefined>()
    private readonly requires = new Map<string, TiluaRequires>()
    private readonly luau = new Map<string, LuauSource | undefined>()
    private readonly initial = new Map<string, Map<object, Expression>>()

    constructor(
        modules: Iterable<LinkedModule>,
        private readonly config: TiluaConfig | undefined,
        private readonly resolveModule: ModuleResolver,
        private readonly inputs: Set<string>,
        /** The modules go in a bundle, and what a `require` loads with them. */
        private readonly bundling = false,
    ) {
        this.byKey = new Map([...modules].map(module => [pathKey(module.file), module]))
    }

    /** The text of a file as it is during this build. */
    readonly readFile = (path: string): string | undefined => {
        if (!this.texts.has(path)) {
            const text = this.byKey.get(pathKey(path))?.text ?? nodeHost.readFile(path)
            this.texts.set(path, text)
            if (text !== undefined) this.inputs.add(resolve(path))
        }
        return this.texts.get(path)
    }

    /** The file that a `require` in the tilua module at `file` loads. */
    requiredBy(file: string, call: CallExpression): string | undefined {
        const requires = this.requiresOf(file)
        return requires?.calls.includes(call) ? this.targetOf(requires, call) : undefined
    }

    /** The Luau module at `file`; `undefined` when it cannot be read. */
    luauAt(file: string): LuauSource | undefined {
        if (!this.luau.has(file)) {
            const text = this.readFile(file)
            let source: LuauSource | undefined
            if (text !== undefined) {
                const { program, errors } = parseLuau(text)
                const requires = luauRequires(file, program)
                const scopes = requires.calls.length ? analyzeLuauScopes(program) : undefined
                const calls = requires.calls.filter(call => (getLuauBinding(scopes!, call.callee as LuauIdentifier)?.kind ?? "global") === "global")
                source = { program, errors, requires, calls }
            }
            this.luau.set(file, source)
        }
        return this.luau.get(file)
    }

    /** What a `require` in the module at `file` means to a bundle; `undefined`
     *  for any other call. */
    required(file: string, call: CallExpression | LuauCall): Required | undefined {
        const luau = isLuauFile(file) ? this.luauAt(file) : undefined
        const requires = luau ? luau.requires : this.requiresOf(file)
        if (!(luau?.calls ?? requires?.calls ?? []).includes(call as never)) return undefined
        const [argument] = call.arguments
        const byPath = argument.type === "StringLiteral"
        return {
            specifier: byPath ? argument.value : textAt(this.readFile(file) ?? "", argument), byPath,
            target: this.targetOf(requires as TiluaRequires, call as CallExpression),
            left: this.isLeft(file, call), line: call.line.start, column: call.column.start,
        }
    }

    /** Every `require` in the module at `file`. */
    requiredIn(file: string): Required[] {
        const calls: readonly (CallExpression | LuauCall)[] = (isLuauFile(file) ? this.luauAt(file)?.calls : this.requiresOf(file)?.calls) ?? []
        return calls.map(call => this.required(file, call)!)
    }

    /** The files that go in a bundle with the module at `file`. With `types`,
     *  those that it only takes types from too. */
    loads(file: string, types: boolean): string[] {
        return this.linksOf(file).filter(link => !link.left && (types || !link.typeOnly)).map(link => link.target)
    }

    /** The files that the module at `file`, of either language, loads. */
    targets(file: string): string[] {
        return this.linksOf(file).map(link => link.target)
    }

    /** What the types of the tilua module at `file` rest on besides its text
     *  and its imports of tilua modules: a hash of every file behind them.
     *  `undefined` when that is nothing. */
    restsOn(file: string): string | undefined {
        const through = this.linksOf(file).filter(link => link.byRequire).map(link => link.target)
        if (!through.length) return undefined
        const reached = new Set(through)
        // Grows while it is walked.
        for (const at of reached) for (const target of this.targets(at)) reached.add(target)
        return hashOf(JSON.stringify([through, [...reached].map(at => [at, this.readFile(at)])]))
    }

    /** Whether any of the types of the module at `file` may come through Luau
     *  or a `require`, one that finds nothing yet included. */
    reachesOut(file: string): boolean {
        return !!this.requiresOf(file)?.calls.length || this.linksOf(file).some(link => link.byRequire)
    }

    /** The circles that end in an error when they are loaded: one of the
     *  `require`s in them asks for a module that is waiting for it. `entry` is
     *  where a bundle starts, which can be a Luau module. */
    circles(entry?: string): Circle[] {
        const own = (member: string): boolean => this.bundling || !isLuauFile(member)
        const circles: Circle[] = []
        const inCircle = new Set<string>()
        const files = new Set([...entry !== undefined ? [entry] : [], ...[...this.byKey.values()].map(module => module.file)])
        for (const file of files) for (const target of this.targets(file)) files.add(target)
        for (const file of files) {
            for (const link of this.atLoad(file)) {
                if (!link.byRequire || inCircle.has(file)) continue
                const path = this.pathBetween(link.target, file)
                if (!path) continue
                // Told where a tilua module takes part. One of Luau modules
                // alone is the build's only if they go in a bundle.
                const all = [file, ...path]
                const at = all.findIndex((member, i) => i < all.length - 1 && own(member))
                if (at < 0) continue
                for (const member of all) inCircle.add(member)
                const members = [...all.slice(at, -1), ...all.slice(0, at + 1)]
                const { line, column } = this.atLoad(members[0]).find(l => l.target === members[1])!
                circles.push({ file: members[0], line, column, files: members })
            }
        }
        return circles
    }

    private atLoad(file: string): readonly Link[] {
        return this.linksOf(file).filter(link => link.atLoad)
    }

    /** The shortest way from one module to another, both ends included. */
    private pathBetween(from: string, to: string): string[] | undefined {
        const cameFrom = new Map<string, string | undefined>([[from, undefined]])
        for (const [at] of cameFrom) {
            if (at === to) {
                const path = [at]
                for (let before = cameFrom.get(at); before !== undefined; before = cameFrom.get(before)) path.unshift(before)
                return path
            }
            for (const { target } of this.atLoad(at)) if (!cameFrom.has(target)) cameFrom.set(target, at)
        }
        return undefined
    }

    private requiresOf(file: string): TiluaRequires | undefined {
        const module = this.byKey.get(pathKey(file))
        if (!module || !/\brequire\b/.test(module.text)) return undefined
        let requires = this.requires.get(file)
        if (!requires) this.requires.set(file, requires = tiluaRequires(file, module.text, module.program(), module.scopes))
        return requires
    }

    /** What `call` loads, spelled as the build spells that file. */
    private targetOf<C extends { arguments: E[] }, E>(requires: { resolve(call: C, config: TiluaConfig | undefined, read: (path: string) => string | undefined): { path?: string } }, call: C): string | undefined {
        const { path } = requires.resolve(call, this.config, this.readFile)
        return path && (this.byKey.get(pathKey(path))?.file ?? path)
    }

    private linksOf(file: string): readonly Link[] {
        let links = this.found.get(file)
        if (!links) this.found.set(file, links = isLuauFile(file) ? this.linksOfLuau(file) : this.linksOfTilua(file))
        return links
    }

    private linksOfTilua(file: string): readonly Link[] {
        const module = this.byKey.get(pathKey(file))
        if (!module) return NOTHING
        const links: Link[] = module.sites.flatMap(({ specifier, typeOnly, kind, line, column }) => {
            const target = this.resolveModule(file, specifier)
            return target === undefined ? [] : [{ target, byRequire: isLuauFile(target), atLoad: !typeOnly && kind !== "dynamic", typeOnly, line, column }]
        })
        const requires = this.requiresOf(file)
        if (requires) links.push(...this.requireLinks(file, requires, requires.calls, module.program().body))
        return links
    }

    private linksOfLuau(file: string): readonly Link[] {
        const source = this.luauAt(file)
        return source ? this.requireLinks(file, source.requires, source.calls, source.program.body) : NOTHING
    }

    private requireLinks(file: string, requires: LuauRequires | TiluaRequires, calls: readonly (CallExpression | LuauCall)[], body: object): Link[] {
        if (!calls.length) return []
        const later = new Set<object>()
        walk(body, node => {
            if (node.type === "FunctionBody") walk(node, inner => { if (inner.type === "CallExpression") later.add(inner) })
        })
        return calls.flatMap(call => {
            const target = this.targetOf(requires as TiluaRequires, call as CallExpression)
            const left = this.isLeft(file, call)
            return target === undefined ? [] : [{ target, byRequire: true, atLoad: !left && !later.has(call), left, line: call.line.start, column: call.column.start }]
        })
    }

    /** Whether a bundle leaves `call` as it is written. In tilua, where an
     *  `import` is what brings a module in, a `require` of an instance found
     *  from `game` asks for the one module every script of the game shares; a
     *  copy in the bundle would be another. */
    private isLeft(file: string, call: CallExpression | LuauCall): boolean {
        return this.bundling && !isLuauFile(file) && this.startsAtGame(file, (call as CallExpression).arguments[0], 0)
    }

    private startsAtGame(file: string, e: Expression | undefined, depth: number): boolean {
        if (!e || depth > 32) return false
        switch (e.type) {
            case "StringLiteral": return depth === 0 && /^@game(?:\/|$)/.test(e.value)
            case "ParenthesizedExpression":
            case "SatisfiesExpression":
            case "TypeAssertionExpression": return this.startsAtGame(file, e.expression, depth)
            case "MemberExpression":
            case "IndexExpression":
            case "MethodCallExpression": return this.startsAtGame(file, e.object, depth + 1)
            case "Identifier": {
                const module = this.byKey.get(pathKey(file))!
                const binding = getBinding(module.scopes(), e)
                if (!binding || binding.kind === "global") return e.name === "game" || e.name === "workspace"
                return this.startsAtGame(file, binding.declarationNode && this.initialOf(module).get(binding.declarationNode), depth + 1)
            }
            default: return false
        }
    }

    /** What each variable of a module is first set to. */
    private initialOf(module: LinkedModule): ReadonlyMap<object, Expression> {
        let initial = this.initial.get(module.file)
        if (!initial) {
            const found = initial = new Map<object, Expression>()
            this.initial.set(module.file, found)
            walk(module.program().body, node => {
                const { name, init } = node as { name?: object; init?: Expression }
                if (node.type === "VariableDeclaration" && name && init) found.set(name, init)
            })
        }
        return initial
    }
}

/** `node` as it is written in `text`, on one line. */
function textAt(text: string, node: { line: { start: number; end: number }; column: { start: number; end: number } }): string {
    const lines = text.split(/\r?\n/).slice(node.line.start - 1, node.line.end)
    if (!lines.length) return ""
    lines[lines.length - 1] = lines[lines.length - 1].slice(0, node.column.end - 1)
    lines[0] = lines[0].slice(node.column.start - 1)
    return lines.map(line => line.trim()).join("")
}

/** A Luau module's name. With its extension, no tilua module has it. */
export const luauModuleName = (root: string, file: string): string => relative(root, file).replace(/\\/g, "/")

/** `walkProject` from an entry of either language, following what a `require`
 *  loads as well as the imports: every module a bundle of it can need. */
export function walkLinked(entry: string, options: WalkOptions & { readonly resolveModule: ModuleResolver; readonly inputs: Set<string> }): {
    files: Map<string, WalkedFile>
    graph: DependencyGraph
    links: Links
    /** The tilua modules that a `require` loads, all that they export. */
    required: ReadonlySet<string>
} {
    const { config, root, resolveModule, inputs, includeTypeImports } = options
    const entries = isLuauFile(entry) ? [] : [entry]
    for (;;) {
        const { files, graph } = walkProject(entries, options)
        const links = new Links(
            [...files.values()].flatMap(({ file, facts, program, scopes }) => facts ? [{ file, text: facts.text, program, scopes, sites: facts.sites }] : []),
            config, resolveModule, inputs, true,
        )
        const known = new Set([...files.keys()].map(pathKey))
        const reached = new Set([entry, ...[...files.values()].filter(file => !file.declaration).map(({ file }) => file)])
        // Grows while it is walked.
        for (const file of reached) {
            for (const target of links.loads(file, includeTypeImports)) if (!target.endsWith(".d.tilua")) reached.add(target)
        }
        const more = [...reached].filter(file => !isLuauFile(file) && !known.has(pathKey(file)))
        if (more.length) {
            entries.push(...more)
            continue
        }
        const modules = new Map<string, ModuleDependencies>()
        const required = new Set<string>()
        for (const file of [...reached, ...graph.modules.keys()]) {
            if (modules.has(file)) continue
            const requires = files.get(file)?.declaration ? [] : links.requiredIn(file)
            for (const { target, left } of requires) if (target !== undefined && !left && !isLuauFile(target)) required.add(target)
            const module = graph.modules.get(file) ?? { file, name: luauModuleName(root, file), dependencies: [] }
            modules.set(file, {
                ...module,
                dependencies: [...module.dependencies, ...requires.map(({ specifier, target, line, column }): Dependency => ({
                    specifier, kind: "require", status: target !== undefined ? "resolved" : "unresolved",
                    ...(target !== undefined && { target }), typeOnly: false, names: [{ name: "*", typeOnly: false, line, column }], line, column,
                }))],
            })
        }
        return { files, graph: { entries: [entry], modules }, links, required }
    }
}
