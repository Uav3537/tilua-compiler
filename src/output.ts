/**
 * Writing the output out: in which Lua, and how it is laid out.
 *
 * The output is Lua 5.1, which every Lua and LuaJIT and Luau read, unless a
 * library in `types` says its Lua writes more (`"luau"` does). The printer is
 * told so, and refuses a node that has no Lua 5.1 spelling instead of writing
 * it: a `+=` or a `continue` lowering let through, or a library runtime written
 * in Luau, is an error at build time rather than at runtime on a Lua that
 * cannot read it.
 */
import { print, PrintError, type Node, type PrintOptions } from "luau-parser"
import type { LuaSyntax } from "@tilua/parser"
import { mangle } from "./mangle.js"
import { splitLocals, upvalueLimit } from "./split.js"

/** The syntax a library may declare that is written differently, not only
 *  run differently: with any of it the output is printed as Luau. `iteration`
 *  and `requireByPath` are spelled as Lua 5.1 spells them. */
const WRITTEN: ReadonlySet<LuaSyntax> = new Set<LuaSyntax>([
    "compoundAssignment", "continue", "ifExpression", "floorDivision", "attributes", "numberLiterals",
])

export interface OutputFormat {
    /** Indentation a block level at a time; none unless given. */
    readonly indent?: "\t" | number
    /** One line, as few `;` as it can take, and every local named short. */
    readonly minify?: boolean
}

/** What the printer is told, for a project whose libraries declare `syntax`. */
export function printOptions(syntax: ReadonlySet<LuaSyntax>, format: OutputFormat = {}): PrintOptions {
    // A key given as `undefined` replaces the printer's own default, so one
    // left unset is left out.
    return {
        syntax: [...syntax].some(s => WRITTEN.has(s)) ? "luau" : "lua51",
        compact: format.minify ?? false,
        ...(format.indent !== undefined && { indent: format.indent }),
    }
}

/** `node` as text, or why it cannot be written in the project's Lua. A body
 *  of too many locals is split (split.ts); minified, a program's locals are
 *  renamed short too. */
export function printOutput(node: Node, options: PrintOptions): { code: string } | { problem: string } {
    try {
        const split = splitLocals(node, { upvalues: upvalueLimit(options.syntax) })
        return { code: print(options.compact && split.type === "Program" ? mangle(split) : split, options) }
    } catch (error) {
        if (!(error instanceof PrintError)) throw error
        return {
            problem: `The output cannot be written as Lua 5.1: ${(error as Error).message.replace(/ \(\d+:\d+\)$/, "")}. `
                + "Nothing in 'types' says the project's Lua has it — \"luau\" does, and \"roblox\" brings \"luau\"",
        }
    }
}
