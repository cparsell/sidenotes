/**
 * Footnote sidenotes inside Live Preview tables.
 *
 * Obsidian renders a table as a block widget and flattens each cell to plain
 * text — `[^2]` becomes a bare `2`, with no element to hang a note on — and
 * CM6 decorations inside a replaced range never reach the DOM. So the
 * footnote-edit ViewPlugin cannot see these references. Instead, read the
 * table's rows and cells out of the SOURCE, find each `[^id]`, locate the
 * matching text in the rendered cell, and inject the sidenote there.
 *
 * Idempotent: a reference that already has its wrapper is left alone, so a
 * pass that finds nothing new never touches the DOM (and never retriggers the
 * plugin's own MutationObserver).
 */
import type { MarkdownView } from 'obsidian'
import type { EditorView } from '@codemirror/view'
import { buildSourceRefOrder, formatNumber, parseFootnoteDefinitions } from './content'
import { applyLineOffset } from './layout-math'
import type { SidenoteWidgetHost } from './widget-host'
import { createFootnoteSidenoteElement } from './widgets'

export interface TableFootnoteHost extends SidenoteWidgetHost {
	getMarkdownView(): MarkdownView | null
	getSourceText(): string
}

// A cell can't hold a definition, so `[^id]:` is a reference here too.
const REF = /\[\^([^\]]+)\]/g

/** Source rows of the table starting at `from`, separator row removed. */
function readTableRows(view: EditorView, from: number): string[][] {
	const doc = view.state.doc
	const rows: string[][] = []
	for (let n = doc.lineAt(from).number; n <= doc.lines; n++) {
		const text = doc.line(n).text
		if (!text.includes('|') || !text.trim()) break
		const cells = text
			.trim()
			.replace(/^\|/, '')
			.replace(/\|$/, '')
			.split(/(?<!\\)\|/)
		if (cells.every(c => /^\s*:?-+:?\s*$/.test(c))) continue
		rows.push(cells)
	}
	return rows
}

/** Approximate what Obsidian renders for a run of source text. */
function plain(s: string): string {
	return s
		.replace(REF, '$1')
		.replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1')
		.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
		.replace(/[*_~`=]/g, '')
}

interface Seg {
	node: Text | null
	text: string
}

function collectSegments(el: Node, hide: boolean, out: Seg[]) {
	el.childNodes.forEach(child => {
		if (child.nodeType === Node.TEXT_NODE) {
			out.push({ node: child as Text, text: child.textContent ?? '' })
		} else if (child.instanceOf(HTMLElement)) {
			if (child.classList.contains('sidenote-margin')) return
			if (child.classList.contains('sidenote-number')) {
				// A wrapper that replaced the digits still stands for them.
				out.push({
					node: null,
					text: hide ? (child.dataset.footnoteId ?? '') : ''
				})
				return
			}
			collectSegments(child, hide, out)
		}
	})
}

function decorateCell(
	host: TableFootnoteHost,
	cell: HTMLElement,
	source: string,
	definitions: Map<string, string>,
	numbers: Map<string, string>
) {
	const hide = host.settings.hideFootnoteNumbers
	const existing = new Map<string, number>()
	cell.querySelectorAll<HTMLElement>('.sidenote-number[data-footnote-id]').forEach(w => {
		const id = w.dataset.footnoteId ?? ''
		existing.set(id, (existing.get(id) ?? 0) + 1)
	})

	const seen = new Map<string, number>()
	let from = 0
	for (const m of source.matchAll(REF)) {
		const id = m[1]
		if (!id) continue
		const ordinal = seen.get(id) ?? 0
		seen.set(id, ordinal + 1)
		const content = definitions.get(id)
		if (!content) continue
		if ((existing.get(id) ?? 0) > ordinal) continue

		const segs: Seg[] = []
		collectSegments(cell, hide, segs)
		const text = segs.map(s => s.text).join('')

		// Prefer the text just before the reference, then fall back to the
		// nth occurrence of the id.
		const before = plain(source.slice(0, m.index))
		let pos = -1
		for (const len of [12, 6, 3]) {
			const tail = before.slice(-len)
			if (!tail) continue
			const at = text.indexOf(tail + id, from)
			if (at >= 0) {
				pos = at + tail.length
				break
			}
		}
		if (pos < 0) pos = text.indexOf(id, from)
		if (pos < 0) continue

		// The digits must sit inside a single text node to be wrapped.
		let start = 0
		let target: Seg | null = null
		for (const s of segs) {
			if (pos >= start && pos + id.length <= start + s.text.length) {
				target = s
				break
			}
			start += s.text.length
		}
		if (!target?.node) continue

		const mid = target.node.splitText(pos - start)
		mid.splitText(id.length)

		const wrapper = createFootnoteSidenoteElement(
			content,
			numbers.get(id) ?? '',
			id,
			host
		)
		wrapper.dataset.tableRef = 'true'
		wrapper.dataset.origText = id
		if (hide) mid.replaceWith(wrapper)
		else mid.after(wrapper)

		from = pos + id.length
	}
}

export function decorateTableFootnotes(
	host: TableFootnoteHost,
	cmRoot: HTMLElement
) {
	if (host.settings.sidenoteFormat !== 'footnote-edit') return
	const widgets = cmRoot.querySelectorAll<HTMLElement>('.cm-table-widget')
	if (widgets.length === 0) return

	const view = (host.getMarkdownView()?.editor as { cm?: EditorView } | undefined)?.cm
	if (!view) return

	const content = host.getSourceText()
	const definitions = parseFootnoteDefinitions(content)
	if (definitions.size === 0) return

	const numbers = new Map<string, string>()
	let counter = 1
	for (const id of buildSourceRefOrder(content)) {
		numbers.set(
			id,
			id.startsWith('mn-')
				? ''
				: formatNumber(counter++, host.settings.numberStyle)
		)
	}

	widgets.forEach(widget => {
		let from: number
		try {
			from = view.posAtDOM(widget)
		} catch {
			return
		}
		const rows = readTableRows(view, from)
		const trs = Array.from(widget.querySelectorAll('tr'))
		// Rows that don't line up one-to-one can't be matched safely.
		if (rows.length === 0 || rows.length !== trs.length) return

		rows.forEach((cells, r) => {
			const tds = Array.from(
				trs[r]?.querySelectorAll<HTMLElement>('td, th') ?? []
			)
			cells.forEach((src, c) => {
				const td = tds[c]
				if (td && /\[\^[^\]]+\]/.test(src)) {
					decorateCell(host, td, src, definitions, numbers)
				}
			})
		})
	})

	// Vertical placement is measured against the cell the note sits in.
	window.requestAnimationFrame(() => {
		cmRoot
			.querySelectorAll<HTMLElement>('.sidenote-number[data-table-ref]')
			.forEach(wrapper => {
				const margin = wrapper.querySelector<HTMLElement>('.sidenote-margin')
				if (margin) applyLineOffset(wrapper, margin, true)
			})
	})
}
