/**
 * Turning a line of the bundle back into a place in the project.
 *
 * A bundle is one Luau file. Everything Luau says at runtime — a traceback, an
 * error's position — is a line in *that* file, which tells the author nothing:
 * the code they wrote lives in `src/shop/buy.tilua`, not on line 4117 of a
 * generated file they have never opened. `console:error` is only worth having
 * if it can say the first one.
 *
 * Lowering stamps every emitted statement with the source line it came from
 * (`LowerResult.origins`), and the bundler knows which file each module's
 * statements were lowered from. What is missing is the third number: which
 * line of the *output* each statement was printed on, which only the printer
 * knows and does not report.
 *
 * So the output is read back. Printing is canonical — `print(parse(print(x)))`
 * is `print(x)` exactly — so parsing the printed text gives the same
 * statements in the same order, each now carrying the line it was printed on.
 * Walking the two trees together pairs them up. If they ever disagree the map
 * is abandoned rather than guessed at: a wrong line is worse than none.
 */
import type { PrintOptions, Program, Statement } from "luau-parser"
import { luauString } from "@tilua/parser"
import { splitLocals, upvalueLimit } from "./split.js"

/** Where a statement was written. */
export interface Origin {
    /** Path of the source file, as the project refers to it. */
    readonly file: string
    /** 1-based line in that file. */
    readonly line: number
}

/** Every statement of `node`, in the order the printer will emit them. Both
 *  trees are walked by this one function, so the order cannot drift between
 *  them — the risk with walking a built tree and a parsed one is that their
 *  keys are in different orders, and using the same walk removes it. */
function statementsOf(node: unknown): Statement[] {
    return statementTree(node).statements
}

/** Every statement under `node`, in order, and the index of the statement
 *  each is inside (-1 for none). */
function statementTree(node: unknown): { statements: Statement[]; parents: number[] } {
    const statements: Statement[] = []
    const parents: number[] = []
    const visit = (value: unknown, parent: number): void => {
        if (!value || typeof value !== "object") return
        if (Array.isArray(value)) return void value.forEach(item => visit(item, parent))
        const record = value as Record<string, unknown>
        let inside = parent
        if (typeof record.type === "string" && record.type.endsWith("Statement")) {
            inside = statements.push(value as Statement) - 1
            parents.push(parent)
        }
        for (const [key, child] of Object.entries(record)) {
            if (key !== "line" && key !== "column") visit(child, inside)
        }
    }
    visit(node, -1)
    return { statements, parents }
}

/**
 * The line of the bundle each source line landed on.
 *
 * `emitted` is the tree that was printed, `printed` a parse of that text, and
 * `origins` says where each emitted statement came from; `printing` is how
 * it was printed. The printer split
 * `emitted` first (split.ts), so it is split here too: a statement it copied
 * came from where its original did. The result maps a
 * bundle line to the place in the project that wrote it.
 */
export function buildLineMap(
    emitted: Program,
    printed: Program,
    origins: WeakMap<Statement, Origin>,
    printing: PrintOptions,
): Map<number, Origin> {
    const originals = new WeakMap<object, object>()
    const split = splitLocals(emitted, {
        upvalues: upvalueLimit(printing.syntax),
        copied: (copy, original) => originals.set(copy, original),
    })
    const originOf = (statement: Statement): Origin | undefined => origins.get((originals.get(statement) ?? statement) as Statement)
    const { statements: before, parents } = statementTree(split)
    const after = statementsOf(printed)
    if (before.length !== after.length) return new Map()

    const map = new Map<number, Origin>()
    for (let i = 0; i < before.length; i++) {
        // The two walks have diverged; nothing after this point can be trusted.
        if (before[i].type !== after[i].type) return new Map()
        const origin = originOf(before[i])
        if (!origin) continue
        const line = after[i].line.start
        // The first statement on a line wins: a line holding several is read
        // as starting where the first of them did.
        if (!map.has(line)) map.set(line, origin)
    }
    // A statement written over several lines that holds no statement of the
    // project's own is all of it the one line it came from — a call whose
    // argument is a function the compiler wrote, say, which Luau reports at
    // the line the call ends on.
    const holds = new Set<number>()
    for (let i = 0; i < before.length; i++) {
        if (!originOf(before[i])) continue
        for (let up = parents[i]; up >= 0 && !holds.has(up); up = parents[up]) holds.add(up)
    }
    for (let i = 0; i < before.length; i++) {
        const origin = originOf(before[i])
        if (!origin || holds.has(i)) continue
        for (let line = after[i].line.start + 1; line <= after[i].line.end; line++) {
            if (!map.has(line)) map.set(line, origin)
        }
    }
    return map
}

/** The digits of the map's numbers, as source maps write them. */
export const VLQ_DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

/** `n` as base-64 VLQ: five bits to a digit, lowest first, the sixth bit set
 *  on every digit but the last, and the sign in the lowest bit. */
function vlq(n: number): string {
    let value = n < 0 ? -n * 2 + 1 : n * 2
    let out = ""
    do {
        const digit = value % 32
        value = Math.floor(value / 32)
        out += VLQ_DIGITS[value > 0 ? digit + 32 : digit]
    } while (value > 0)
    return out
}

/** The map as Luau source: `unpack({ "src/a.tilua", ... }, "QAGC...")`, which
 *  the bundle's `lineMap` turns back into `{ [12] = { "src/a.tilua", 3 } }`.
 *
 *  Written out in full, a file's name on every line, the map was often the
 *  larger part of a bundle. Each line is three numbers here instead, counted
 *  from the line before: mostly one digit each.
 *
 *  Written as text rather than built as a tree because it is data, it is large,
 *  and it is the one thing in the output whose own line numbers do not matter. */
export function lineMapSource(map: ReadonlyMap<number, Origin>, unpack: string): string {
    const entries = [...map.entries()].sort((a, b) => a[0] - b[0])
    const files: string[] = []
    const indexes = new Map<string, number>()
    let data = ""
    let line = 0, file = 0, source = 0
    for (const [at, origin] of entries) {
        const name = origin.file.replace(/\\/g, "/")
        if (!indexes.has(name)) indexes.set(name, files.push(name))
        const index = indexes.get(name)!
        data += vlq(at - line) + vlq(index - file) + vlq(origin.line - source)
        line = at
        file = index
        source = origin.line
    }
    return `${unpack}({${files.map(luauString).join(",")}},${luauString(data)})`
}
