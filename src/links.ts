/**
 * What the modules of a build load of each other through Luau: a tilua module
 * that imports a `.luau`, one that calls `require`, and what a Luau module
 * requires in turn.
 *
 * The walk of imports (dependencies.ts) knows none of the last two: a
 * `require` is no import, and is compiled as it is written. They matter for
 * the types, for what a build may keep of the last one, and because Luau's own
 * `require` refuses the circles that tilua's modules may form.
 */
import { resolve } from "node:path"
import { isLuauFile, luauRequires, pathKey, tiluaRequires, walk, type LuauRequires, type TiluaRequires } from "@tilua/luau-interop"
import { nodeHost, type CallExpression, type Program, type ScopeAnalysis, type TiluaConfig } from "@tilua/parser"
import { parseWithRecovery as parseLuau } from "luau-parser"
import { hashOf } from "./cache.js"
import type { ImportSite, ModuleResolver } from "./dependencies.js"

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

const NOTHING: readonly Link[] = []

export class Links {
    private readonly byKey: ReadonlyMap<string, LinkedModule>
    private readonly found = new Map<string, readonly Link[]>()
    private readonly texts = new Map<string, string | undefined>()
    private readonly requires = new Map<string, TiluaRequires>()

    constructor(
        modules: Iterable<LinkedModule>,
        private readonly config: TiluaConfig | undefined,
        private readonly resolveModule: ModuleResolver,
        private readonly inputs: Set<string>,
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
     *  `require`s in them asks for a module that is waiting for it. */
    circles(): Circle[] {
        const circles: Circle[] = []
        const inCircle = new Set<string>()
        const files = new Set([...this.byKey.values()].map(module => module.file))
        for (const file of files) for (const target of this.targets(file)) files.add(target)
        for (const file of files) {
            for (const link of this.atLoad(file)) {
                if (!link.byRequire || inCircle.has(file)) continue
                const path = this.pathBetween(link.target, file)
                if (!path) continue
                // Told where a tilua module takes part. One of Luau modules
                // alone is not the build's.
                const all = [file, ...path]
                const at = all.findIndex((member, i) => i < all.length - 1 && !isLuauFile(member))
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
            return target === undefined ? [] : [{ target, byRequire: isLuauFile(target), atLoad: !typeOnly && kind !== "dynamic", line, column }]
        })
        const requires = this.requiresOf(file)
        if (requires) links.push(...this.requireLinks(requires, module.program().body))
        return links
    }

    private linksOfLuau(file: string): readonly Link[] {
        const text = this.readFile(file)
        if (text === undefined) return NOTHING
        const { program } = parseLuau(text)
        return this.requireLinks(luauRequires(file, program), program.body)
    }

    private requireLinks(requires: LuauRequires | TiluaRequires, body: object): Link[] {
        if (!requires.calls.length) return []
        const later = new Set<object>()
        walk(body, node => {
            if (node.type === "FunctionBody") walk(node, inner => { if (inner.type === "CallExpression") later.add(inner) })
        })
        return requires.calls.flatMap(call => {
            const target = this.targetOf(requires as TiluaRequires, call as CallExpression)
            return target === undefined ? [] : [{ target, byRequire: true, atLoad: !later.has(call), line: call.line.start, column: call.column.start }]
        })
    }
}
