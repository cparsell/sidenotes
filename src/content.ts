import type { App } from 'obsidian'
import type { SidenoteSettings } from './settings'
import { renderEmbed } from './embeds'
import { renderBareCitation, renderBracketCitation } from './citations'
import { mathSource, renderMathNode } from './math'
import { FOOTNOTE_REF_REGEX } from './patterns'
import {
	BARE_CITATION_SOURCE,
	BRACKET_CITATION_SOURCE
} from './citations/parse'

// ==================== Number Formatting ====================

export function formatNumber(
	num: number,
	style: SidenoteSettings['numberStyle']
): string {
	switch (style) {
		case 'roman':
			return toRoman(num)
		case 'letters':
			return toLetters(num)
		case 'arabic':
		default:
			return String(num)
	}
}

function toRoman(num: number): string {
	const romanNumerals: [number, string][] = [
		[1000, 'm'],
		[900, 'cm'],
		[500, 'd'],
		[400, 'cd'],
		[100, 'c'],
		[90, 'xc'],
		[50, 'l'],
		[40, 'xl'],
		[10, 'x'],
		[9, 'ix'],
		[5, 'v'],
		[4, 'iv'],
		[1, 'i']
	]
	let result = ''
	for (const [value, numeral] of romanNumerals) {
		while (num >= value) {
			result += numeral
			num -= value
		}
	}
	return result || 'i'
}

function toLetters(num: number): string {
	if (num <= 0) return 'a' // Handle edge case
	let result = ''
	while (num > 0) {
		num--
		result = String.fromCharCode(97 + (num % 26)) + result
		num = Math.floor(num / 26)
	}
	return result
}

// ==================== Text Normalization ====================

export function normalizeText(s: string): string {
	return (s ?? '')
		.replace(/<br\s*\/?>/gi, '\n') // Preserve <br> as newlines
		.replace(/[ \t]+/g, ' ') // Collapse spaces/tabs (but not \n)
		.trim()
}

/**
 * Append text to a fragment, converting \n to <br> elements.
 */
function appendTextWithBreaks(
	frag: DocumentFragment | HTMLElement,
	text: string
) {
	const parts = text.split('\n')
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i] ?? ''

		if (part) {
			frag.appendChild(document.createTextNode(part))
		}
		if (i < parts.length - 1) {
			frag.appendChild(createEl('br'))
		}
	}
}

/** True when the text contains an embed (`![[file]]` or `![alt](path)`). */
export function containsEmbed(text: string): boolean {
	return /!\[\[[^\]]+\]\]|!\[[^\]]*\]\([^)\s]+\)/.test(text)
}

/** Inline formats shared by every sidenote render; groups 1-13. */
const INLINE_FORMATS_SOURCE = String.raw`\*\*(.+?)\*\*|__(.+?)__|\*([^*]+?)\*|!\[\[([^\]|]+)(?:\|([^\]]+))?\]\]|!\[([^\]]*)\]\(([^)\s]+)\)|(?<![*_])_([^_]+?)_(?![*_])|\x60([^\x60]+)\x60|\[([^\]]+)\]\(([^)\s]+)\)|\[\[([^\]|]+)(?:\|([^\]]+))?\]\]`

/**
 * Render markdown-formatted text to a DocumentFragment.
 * Supports: **bold**, *italic*, _italic_, `code`, [links](url), and [[wiki links]]
 * @param text The markdown-formatted text to render
 * @param app Obsidian's App instance, used to resolve internal-link clicks
 * @param sourcePath Path of the note containing the text, used to resolve embeds
 *   and the note's `bibliography` property (defaults to the active file)
 * @param opts.citations Render Pandoc citations (default true). Pass false when
 *   the result is compared against text Obsidian rendered itself, which leaves
 *   citations as written.
 */
export function renderLinksToFragment(
	text: string,
	app: App,
	sourcePath = app.workspace.getActiveFile()?.path ?? '',
	opts: { citations?: boolean } = {}
): DocumentFragment {
	const withCitations = opts.citations !== false
	const frag = createFragment()

	// Combined regex for all supported formats:
	// - Bold: **text** or __text__
	// - Italic: *text* or _text_ (but not inside **)
	// - Code: `text`
	// - Embeds: ![[file|size]] and ![alt](path)
	// - Markdown links: [text](url)
	// - Wiki links: [[target]] or [[target|display]]
	// - Math: $$display$$ (group 14) and $inline$ (group 15)
	// - Citations: [@key, 42] (group 16) and @key [loc] (groups 17-18), last so
	//   every other form takes precedence at the same position
	const combinedRe = new RegExp(
		// Math is groups 14 (display) and 15 (inline), citations 16-18
		INLINE_FORMATS_SOURCE +
			`|${mathSource()}` +
			(withCitations
				? `|${BRACKET_CITATION_SOURCE}|${BARE_CITATION_SOURCE}`
				: ''),
		'g'
	)

	let last = 0
	let m: RegExpExecArray | null

	// An embed is a block in the margin, so it already starts and ends on its
	// own line. A line break typed next to one would add an empty line (and
	// change the margin's height), so those are dropped.
	let afterEmbed = false
	const appendText = (segment: string, beforeEmbed: boolean) => {
		let seg = segment
		if (afterEmbed) seg = seg.replace(/^[ \t]*\n/, '')
		if (beforeEmbed) seg = seg.replace(/\n[ \t]*$/, '')
		if (seg) appendTextWithBreaks(frag, seg)
	}

	while ((m = combinedRe.exec(text)) !== null) {
		const start = m.index
		const fullMatch = m[0]
		const isEmbed =
			m[4] !== undefined || m[7] !== undefined || m[14] !== undefined

		// Add text before the match
		if (start > last) {
			appendText(text.slice(last, start), isEmbed)
		}

		if (m[1] !== undefined) {
			// Bold: **text**
			const strong = createEl('strong')
			strong.textContent = m[1]
			frag.appendChild(strong)
		} else if (m[2] !== undefined) {
			// Bold: __text__
			const strong = createEl('strong')
			strong.textContent = m[2]
			frag.appendChild(strong)
		} else if (m[3] !== undefined) {
			// Italic: *text*
			const em = createEl('em')
			em.textContent = m[3]
			frag.appendChild(em)
		} else if (m[4] !== undefined || m[7] !== undefined) {
			// Embed: ![[file|size]] or ![alt](path)
			const isWiki = m[4] !== undefined
			const target = (isWiki ? m[4] : m[7])?.trim() ?? ''
			const alias = isWiki ? m[5]?.trim() : m[6]?.trim()
			frag.appendChild(
				renderEmbed(app, target, alias, sourcePath, fullMatch)
			)
		} else if (m[8] !== undefined) {
			// Italic: _text_
			const em = createEl('em')
			em.textContent = m[8]
			frag.appendChild(em)
		} else if (m[9] !== undefined) {
			// Code: `text`
			const code = createEl('code')
			code.textContent = m[9]
			frag.appendChild(code)
		} else if (m[10] !== undefined && m[11] !== undefined) {
			// Markdown link: [text](url)
			const label = m[10]
			const url = m[11].trim()

			const isExternal =
				url.startsWith('http://') ||
				url.startsWith('https://') ||
				url.startsWith('mailto:')

			const a = createEl('a')
			a.textContent = label

			if (isExternal) {
				a.href = url
				a.className = 'external-link'
				a.rel = 'noopener noreferrer'
				a.target = '_blank'
			} else {
				// Treat as internal link
				a.className = 'internal-link'
				a.setAttribute('data-href', url)
				a.addEventListener('click', e => {
					e.preventDefault()
					e.stopPropagation()
					void app.workspace.openLinkText(url, '', false)
				})
			}
			frag.appendChild(a)
		} else if (m[12] !== undefined) {
			// Wiki link: [[target]] or [[target|display]]
			const target = m[12].trim()
			const display = m[13]?.trim() || target

			const a = createEl('a')
			a.textContent = display
			a.className = 'internal-link'
			a.setAttribute('data-href', target)
			a.addEventListener('click', e => {
				e.preventDefault()
				e.stopPropagation()
				void app.workspace.openLinkText(target, '', false)
			})
			frag.appendChild(a)
		} else if (m[14] !== undefined || m[15] !== undefined) {
			// LaTeX. Falls back to the text as written until MathJax is ready.
			const node = renderMathNode(
				(m[14] ?? m[15]) as string,
				m[14] !== undefined
			)
			if (node) frag.appendChild(node)
			else appendTextWithBreaks(frag, fullMatch)
		} else if (m[16] !== undefined || m[17] !== undefined) {
			// Pandoc citation. Falls back to the text as written when there is
			// no bibliography, it is still loading, or the text is not one.
			const node =
				m[16] !== undefined
					? renderBracketCitation(m[16], fullMatch, sourcePath)
					: renderBareCitation(m[17] ?? '', m[18], fullMatch, sourcePath)
			if (node) frag.appendChild(node)
			else appendTextWithBreaks(frag, fullMatch)
		}

		last = start + fullMatch.length
		afterEmbed = isEmbed
	}

	// Add remaining text
	if (last < text.length) {
		appendText(text.slice(last), false)
	}

	return frag
}

// ==================== Footnote Parsing ====================

/**
 * Determine whether an element or footnote ID represents a margin note
 * (unnumbered sidenote).
 * - HTML format: <span class="sidenote margin-note">
 * - Footnote format: [^mn-...]
 */
export function isMarginNote(elOrId: HTMLElement | string): boolean {
	if (typeof elOrId === 'string') {
		// Footnote ID — margin note if it starts with "mn-"
		return elOrId.startsWith('mn-')
	}
	// HTML element — margin note if it has the "margin-note" class
	return elOrId.classList.contains('margin-note')
}

export type SidenoteSide = 'left' | 'right'

/**
 * Resolve the text-align value for a sidenote physically rendered on the
 * given margin side, from the plugin's "Text alignment" setting.
 *
 * Shared between the on-screen CSS variables (css-vars.ts) and the PDF export
 * inline styles (print-export.ts) so the two paths cannot drift apart — which
 * is exactly what happened before this existed: PDF export hardcoded
 * right-alignment for the left margin regardless of this setting.
 *
 * `textAlignment`'s type has no "auto" value today — every option ("left",
 * "right", "justify") is used verbatim regardless of side. The `side`
 * fallback is unreachable given that type, but kept for forward-compatibility
 * if an "auto" choice is ever reintroduced: ragged-left (flush right) for a
 * sidenote in the LEFT margin, since it then faces body text sitting to its
 * right, and the mirror for the right margin.
 */
export function resolveSidenoteTextAlign(
	textAlignment: SidenoteSettings['textAlignment'],
	side: SidenoteSide
): 'left' | 'right' | 'justify' {
	if (
		textAlignment === 'left' ||
		textAlignment === 'right' ||
		textAlignment === 'justify'
	) {
		return textAlignment
	}
	return side === 'left' ? 'right' : 'left'
}

/**
 * Explicit per-sidenote margin override, letting an individual sidenote sit
 * in the opposite margin from the global "Sidenote position" setting.
 * - HTML format: <span class="sidenote right"> / <span class="sidenote left">
 * - Footnote format: a trailing -r / -l suffix on the ID, composable with the
 *   mn- prefix, e.g. [^3-r] or [^mn-2-l]
 * Returns null when there's no override, so callers fall back to the global
 * setting.
 */
export function getSidenoteSideOverride(
	elOrId: HTMLElement | string
): SidenoteSide | null {
	if (typeof elOrId === 'string') {
		if (/-r$/i.test(elOrId)) return 'right'
		if (/-l$/i.test(elOrId)) return 'left'
		return null
	}
	if (elOrId.classList.contains('right')) return 'right'
	if (elOrId.classList.contains('left')) return 'left'
	return null
}

/**
 * Strip a trailing side-override suffix (-r/-l) from a footnote ID for
 * display purposes, e.g. "3-r" -> "3", "mn-2-l" -> "mn-2". IDs without a
 * suffix are returned unchanged.
 */
export function stripSideSuffix(id: string): string {
	return id.replace(/-[rl]$/i, '')
}

export function parseFootnoteDefinitions(
	content: string
): Map<string, string> {
	const definitions = new Map<string, string>()

	// Match footnote definitions: [^id]: text
	// The text can span multiple lines if indented
	const lines = content.split('\n')
	let currentId: string | null = null
	let currentText: string[] = []

	for (const line of lines) {
		// Check for new footnote definition
		const defMatch = line.match(/^\[\^([^\]]+)\]:\s*(.*)$/)

		if (defMatch) {
			// Save previous footnote if exists
			if (currentId !== null) {
				definitions.set(currentId, currentText.join('\n').trim())
			}

			currentId = defMatch[1] || null
			currentText = defMatch[2] ? [defMatch[2]] : []
		} else if (currentId !== null) {
			// Check for continuation line (indented)
			if (line.match(/^[ \t]+\S/)) {
				currentText.push(line.trim())
			} else if (line.trim() === '') {
				// Empty line might end the footnote or be part of it
				// We'll be conservative and end it
				definitions.set(currentId, currentText.join('\n').trim())
				currentId = null
				currentText = []
			} else {
				// Non-indented, non-empty line ends the footnote
				definitions.set(currentId, currentText.join('\n').trim())
				currentId = null
				currentText = []
			}
		}
	}

	// Don't forget the last footnote
	if (currentId !== null) {
		definitions.set(currentId, currentText.join('\n').trim())
	}

	return definitions
}

/**
 * Footnote IDs in the order their references appear in the source, which is
 * the order Obsidian numbers them when rendering.
 */
export function buildSourceRefOrder(content: string): string[] {
	const order: string[] = []
	if (!content) return order

	const refOrderRegex = FOOTNOTE_REF_REGEX()
	let match: RegExpExecArray | null
	while ((match = refOrderRegex.exec(content)) !== null) {
		const id = match[1]
		if (id && !order.includes(id)) {
			order.push(id)
		}
	}
	return order
}

/**
 * Strip Obsidian's `fn-`/`fnref-` prefix and its per-render hash suffix
 * (`fnref-1-a1b2c3` → `1`, `fnref-1` → `1`).
 */
export function parseFootnoteIdString(
	raw: string,
	prefix: 'fn' | 'fnref'
): string | null {
	if (!raw) return null

	const hashMatch = raw.match(
		new RegExp(`^${prefix}-(.+?)-[a-f0-9]+$`, 'i')
	)
	if (hashMatch?.[1]) return hashMatch[1]

	const simpleMatch = raw.match(new RegExp(`^${prefix}-(.+)$`, 'i'))
	return simpleMatch?.[1] ?? null
}

/**
 * Resolve the footnote ID a rendered reference points at. Accepts either
 * the `<sup>` or the inner `a.footnote-link`, and falls back to the
 * displayed number when the markup carries no usable ID.
 */
export function resolveFootnoteBaseId(el: HTMLElement): string | null {
	const sup = el.tagName === 'SUP' ? el : (el.closest('sup') ?? el)
	const anchor = el.tagName === 'A' ? el : sup.querySelector('a')

	const candidates = [
		sup.dataset.footnoteId || '',
		sup.id || '',
		anchor?.id || ''
	]
	for (const raw of candidates) {
		const id = parseFootnoteIdString(raw, 'fnref')
		if (id) return id
	}

	const href = anchor?.getAttribute('href') ?? ''
	if (href.startsWith('#')) {
		const id = parseFootnoteIdString(href.slice(1), 'fn')
		if (id) return id
	}

	// Last resort: the displayed number, e.g. "[1]"
	const numMatch = (sup.textContent ?? '').trim().match(/^\[?(\d+)\]?$/)
	return numMatch?.[1] ?? null
}
