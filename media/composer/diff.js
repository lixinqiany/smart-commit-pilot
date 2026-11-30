import { el, button } from './controls.js';
import { blockPicker } from './selection.js';

// A collapsed file only needs its totals. Skip Git headers and inspect the first
// character of each hunk line without retaining a row for every edit.
function patchCounts(patch) {
    const first = /(?:^|\n)@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(patch);
    let adds = 0, dels = 0;
    if (first) {
        let newline = patch.indexOf('\n', first.index + first[0].length);
        while (newline !== -1) {
            const prefix = patch[newline + 1];
            if (prefix === '+') adds++;
            else if (prefix === '-') dels++;
            newline = patch.indexOf('\n', newline + 1);
        }
    }
    return {adds, dels};
}

function* patchRows(patch) {
    let before = 0, after = 0, inHunk = false;
    for (let start = 0; start < patch.length;) {
        const end = patch.indexOf('\n', start);
        const line = patch.slice(start, end < 0 ? patch.length : end);
        start = end < 0 ? patch.length : end + 1;
        const range = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
        if (range) { before = +range[1]; after = +range[2]; inHunk = true; }
        if (!inHunk && /^(diff --git |index |--- |\+\+\+ )/.test(line)) continue;
        const kind = !inHunk || range || line[0] === '\\' ? 'info' :
            line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : 'context';
        yield [kind, kind === 'del' || kind === 'context' ? before++ : '',
            kind === 'add' || kind === 'context' ? after++ : '', line];
    }
}
export function fileDiff(file, first, labels, selection) {
    const {adds, dels} = patchCounts(file.patch);
    const fileBox = el('details', 'file');
    const title = el('summary');
    title.append(el('span', 'chevron'), el('span', 'filepath', file.path));
    if (adds || dels) title.append(el('span', 'plus', '+' + adds), el('span', 'minus', '−' + dels));
    fileBox.append(title);
    let rows, next;
    const scroll = el('div', 'diff-scroll');
    scroll.tabIndex = 0;
    scroll.setAttribute('aria-label', file.path);
    const code = el('div', 'code');
    scroll.append(code);
    const more = button(labels.more, 'more', renderPage);
    function renderPage() {
        const fragment = document.createDocumentFragment();
        if (!rows) {
            rows = patchRows(file.patch);
            next = rows.next();
        }
        for (let i = 0; i < 200 && !next.done; i++, next = rows.next()) {
            const [kind, before, after, text] = next.value;
            const row = el('div', 'line ' + kind);
            row.append(el('span', 'gutter', before), el('span', 'gutter', after), el('code', '', text));
            fragment.append(row);
        }
        code.append(fragment);
        more.hidden = next.done;
    }
    const patch = el('div');
    patch.append(scroll, more);
    if (selection && file.blocks?.length) {
        let picker;
        const toolbar = el('div', 'diff-tools');
        const toggle = button(labels.pickParts, 'text-button', () => {
            if (!picker) {
                picker = blockPicker(file, selection, labels);
                fileBox.append(picker);
            }
            patch.hidden = !patch.hidden;
            picker.hidden = !patch.hidden;
            toggle.textContent = patch.hidden ? labels.fullDiff : labels.pickParts;
            toggle.setAttribute('aria-pressed', String(patch.hidden));
        });
        toggle.setAttribute('aria-pressed', 'false');
        toolbar.append(toggle);
        fileBox.append(toolbar);
    }
    fileBox.append(patch);
    fileBox.addEventListener('toggle', () => { if (fileBox.open && !rows) renderPage(); });
    fileBox.open = first;
    return fileBox;
}
