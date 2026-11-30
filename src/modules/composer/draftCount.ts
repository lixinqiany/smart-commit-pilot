import { l10n } from 'vscode';

// Only turn explicit count directives into hard constraints. Free-form guidance still goes to the planner.
const englishNumbers = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
    'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];
const chineseDigits = '零一二三四五六七八九';
function numberValue(text: string): number {
    if (/^\d+$/.test(text)) { return Number(text); }
    if (/^[a-z]/.test(text)) { return englishNumbers.indexOf(text); }
    const [tens, ones] = text.replace(/[两兩]/g, '二').split('十');
    if (ones === undefined) { return chineseDigits.indexOf(tens); }
    return (tens ? chineseDigits.indexOf(tens) : 1) * 10 + (ones ? chineseDigits.indexOf(ones) : 0);
}

const englishNumber = '(\\d+|' + englishNumbers.join('|') + ')';
const englishUnit = '(?:commits?|drafts?|groups?)';
const englishTarget = new RegExp('\\b(?:into|make|create|generate|produce|return|want|need|exactly)\\s+(?:exactly\\s+)?' +
    englishNumber + '\\s+(?:(?:separate|distinct|atomic)\\s+)?' + englishUnit + '\\b');
const englishShort = new RegExp('^(?:(?:please\\s+)?split\\s+)?' + englishNumber + '\\s+' + englishUnit + '$');
const bareInto = new RegExp('\\b(?:split|divide|group)\\s+(?:into\\s+)?' + englishNumber + '$');

const chineseNumber = '(\\d+|[一二三四五六七八九两兩]?十[一二三四五六七八九]?|[零一二三四五六七八九两兩])';
const chineseUnit = '\\s*(?:[个個笔筆次份组組]\\s*)?';
const chineseNoun = '(?:(?:[独獨]立的?)?\\s*(?:提交|草稿|commits?)(?![a-z]))';
const chineseTarget = new RegExp('(?:拆分?|分割|分成?|分[为為]|[划劃]分|合[并併]|整理|生成|[创創]建|建立|要|共[计計]|[总總]共)' +
    '\\s*(?:成|[为為]|到)?\\s*' + chineseNumber + chineseUnit + '(?:' + chineseNoun + '|$)');
const chineseShort = new RegExp('^' + chineseNumber + chineseUnit + chineseNoun + '?$');
const countLabel = new RegExp('(?:提交|草稿|commit|拆分)(?:数量|數量|[数數])\\s*[:为為=]?\\s*' + chineseNumber + chineseUnit + '$');
const qualifiedChinese = /至少|最多|至多|不超[过過]|左右|大[约約概]|[约約]|[尽盡]量|不要|[别別]拆|不必|[无無]需|如果|假如|[\d一二三四五六七八九十]\s*[-–~至到或]\s*[\d一二三四五六七八九十]/;
const qualifiedEnglish = /\b(?:at (?:least|most)|up to|no more than|about|around|roughly|approximately|ideally|between|or|if|not|never|avoid)\b|n't\b/;

export function requestedDraftCount(guidance: string, inReview = false): number | undefined {
    const counts = new Set<number>();
    let hasCountContext = inReview;
    for (const clause of guidance.normalize('NFKC').toLowerCase().split(/[,，。;；!?！？\n]|\.(?!\d)|(?:并且?|並且?|然后|然後)(?=\s*(?:拆|分|改成|改[为為]))/)) {
        const text = clause.trim();
        if (!text || qualifiedChinese.test(text) || qualifiedEnglish.test(text)) { continue; }
        const correction = /^(?:请|請|再|还是|還是)?\s*(?:改成|改[为為]|调整为|調整為)\s*(.+)$/.exec(text);
        const revised = correction && chineseShort.exec(correction[1]);
        if (revised && (hasCountContext || /提交|草稿|commit/i.test(correction[1]))) {
            counts.clear();
            counts.add(numberValue(revised[1]));
            continue;
        }
        const match = englishTarget.exec(text) ?? englishShort.exec(text) ?? bareInto.exec(text) ??
            chineseTarget.exec(text) ?? chineseShort.exec(text) ?? countLabel.exec(text);
        if (!match) { continue; }
        hasCountContext = true;
        const before = text.slice(0, match.index);
        const after = text.slice(match.index + match[0].length).trimStart();
        if (/^(?:会|會|有点|有點)?太[多少]/.test(after)) { continue; }
        if (/每[个個组組]|\b(?:for each|per)\b/.test(before) ||
            /^(?:以[内內上下]|之[内內]|per\b|for each\b|中的)/.test(after)) { continue; }
        counts.add(numberValue(match[1]));
    }
    if (counts.size === 1) { return [...counts][0]; }
}

export function checkCount(actual: number, expected?: number) {
    if (expected !== undefined && actual !== expected) {
        throw new Error(l10n.t('Requested {0} drafts, but the model returned {1}.', expected, actual));
    }
}
