/**
 * Turning a line of the bundle back into a place in the project.
 *
 * A bundle is one Luau file. Everything Luau says at runtime — a traceback, an
 * error's position — is a line in *that* file, which tells the author nothing:
 * the code they wrote lives in `src/shop/buy.tilua`, not on line 4117 of a
 * generated file they have never opened. `console:error` is only worth having
 * if it can say the first one.
 *
 * Lowering stamps every emitted statement with the source lines it came from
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
 *
 * Statements are not the only things the printer starts a line with: an
 * `elseif`, every field of a table, and what follows a function's `end` in
 * the expression around it (`end, x)`, `until x`) are lines of their own, and
 * an error can be raised on any of them. Those are paired up too.
 */
import type { PrintOptions, Program } from "luau-parser"
import { luauString } from "@tilua/parser"
import { splitLocals, upvalueLimit } from "./split.js"

/** Where a statement was written. */
export interface Origin {
    /** Path of the source file, as the project refers to it. */
    readonly file: string
    /** 1-based line in that file. */
    readonly line: number
}

/** Where an emitted node was written: the lines it spans in its file. */
export interface SourceOrigin extends Origin {
    /** The last line, 1-based; `line` is the first. */
    readonly end: number
}

/** A node that starts a line of its own in the printed output. */
interface Anchor {
    readonly node: { readonly line?: { readonly start: number; readonly end: number } }
    /** What it is, so the two walks can be checked against each other. */
    readonly kind: string
    /** The index of the anchor it is inside, -1 for none. */
    readonly parent: number
}

/** Every anchor under `node`, in the order the printer will emit them. Both
 *  trees are walked by this one function, so the order cannot drift between
 *  them — the risk with walking a built tree and a parsed one is that their
 *  keys are in different orders, and using the same walk removes it.
 *
 *  A table field's value is the anchor for the field: luau-parser gives the
 *  field itself no position, and its value starts the line the field does.
 *  Other expressions are not anchors — the printer adds parentheses that the
 *  built tree does not have — and neither is anything under them but the
 *  statements and fields of a function written there. */
function anchorsOf(node: unknown): Anchor[] {
    const anchors: Anchor[] = []
    const visit = (value: unknown, parent: number, field: boolean): void => {
        if (!value || typeof value !== "object") return
        if (Array.isArray(value)) return void value.forEach(item => visit(item, parent, false))
        const record = value as Record<string, unknown>
        const type = typeof record.type === "string" ? record.type : ""
        const kind = type.endsWith("Statement") || type === "IfClause" ? type : field ? "field" : undefined
        let inside = parent
        if (kind !== undefined) inside = anchors.push({ node: record as Anchor["node"], kind, parent }) - 1
        const fields = type.startsWith("TableField")
        for (const [key, child] of Object.entries(record)) {
            if (key !== "line" && key !== "column") visit(child, inside, fields && key === "value")
        }
    }
    visit(node, -1, false)
    return anchors
}

type Positioned = { readonly type?: string; readonly line?: { readonly start: number; readonly end: number } }

/** Walks the expressions under the anchor `built` and its parse `parsed`
 *  together, telling `pair` of each node both have, and stopping at the
 *  anchors and blocks inside, which are paired on their own. Where the trees
 *  differ the walk leaves that part out, rather than the whole map: the
 *  anchors already agree. The printer brackets what the built tree may not,
 *  so a parenthesis only the parse has is looked through. */
function pairExpressions(built: object, parsed: object, pair: (node: object, parsed: Positioned) => void): void {
    const walk = (a: unknown, b: unknown, top: boolean): void => {
        if (!a || !b || typeof a !== "object" || typeof b !== "object") return
        if (Array.isArray(a) || Array.isArray(b)) {
            if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return
            return void a.forEach((item, i) => walk(item, b[i], false))
        }
        const left = a as Record<string, unknown> & Positioned
        let right = b as Record<string, unknown> & Positioned
        while (right.type === "ParenthesizedExpression" && left.type !== "ParenthesizedExpression") {
            right = right.expression as Record<string, unknown> & Positioned
            if (!right || typeof right !== "object") return
        }
        if (left.type !== right.type) return
        if (!top && left.type !== undefined
            && (left.type.endsWith("Statement") || left.type === "IfClause" || left.type === "Block")) return
        if (left.type !== undefined) pair(left, right)
        for (const [key, child] of Object.entries(left)) {
            if (key !== "line" && key !== "column") walk(child, right[key], false)
        }
    }
    walk(built, parsed, true)
}

/**
 * The line of the bundle each source line landed on.
 *
 * `emitted` is the tree that was printed, `printed` a parse of that text, and
 * `origins` says where each emitted node came from; `printing` is how
 * it was printed. The printer split
 * `emitted` first (split.ts), so it is split here too: a node it copied
 * came from where its original did. The result maps a
 * bundle line to the place in the project that wrote it.
 */
export function buildLineMap(
    emitted: Program,
    printed: Program,
    origins: WeakMap<object, SourceOrigin>,
    printing: PrintOptions,
): Map<number, Origin> {
    const originals = new WeakMap<object, object>()
    const split = splitLocals(emitted, {
        upvalues: upvalueLimit(printing.syntax),
        copied: (copy, original) => originals.set(copy, original),
    })
    const originOf = (node: object): SourceOrigin | undefined => origins.get(originals.get(node) ?? node)
    const before = anchorsOf(split)
    const after = anchorsOf(printed)
    if (before.length !== after.length) return new Map()
    // The two walks have diverged; nothing can be trusted.
    if (before.some((anchor, i) => anchor.kind !== after[i].kind)) return new Map()

    const found = before.map(anchor => originOf(anchor.node))
    const spans = after.map(anchor => anchor.node.line ?? { start: 0, end: 0 })
    const map = new Map<number, Origin>()
    const place = (line: number, origin: SourceOrigin, at: number): void => {
        if (line > 0 && !map.has(line)) map.set(line, { file: origin.file, line: at })
    }
    // The first anchor on a line wins: a line holding several is read as
    // starting where the first of them did.
    found.forEach((origin, i) => {
        if (origin) place(spans[i].start, origin, origin.line)
    })
    // Then the expressions in each, on a line no anchor starts: an argument
    // or operand the printer put on a line of its own (`breakBefore`), what
    // follows a function argument's `end`.
    before.forEach((anchor, i) => {
        pairExpressions(anchor.node, after[i].node, (node, parsed) => {
            const origin = originOf(node)
            if (origin && parsed.line) place(parsed.line.start, origin, origin.line)
        })
    })
    // The last line of something printed over several is where it ended in
    // the source too: `end, x)` after a function argument, `until x`.
    found.forEach((origin, i) => {
        if (origin && spans[i].end > spans[i].start) place(spans[i].end, origin, origin.end)
    })
    // Any other line is the innermost anchor's around it: a statement the
    // compiler wrote, a parameter's default, lines of a call whose argument
    // is a function. Anchors come outermost first, so a later one is inside.
    const around = new Map<number, SourceOrigin>()
    found.forEach((origin, i) => {
        if (!origin) return
        for (let line = spans[i].start; line <= spans[i].end; line++) around.set(line, origin)
    })
    for (const [line, origin] of around) place(line, origin, origin.line)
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
