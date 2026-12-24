// What a goal in plain words says, in English and Russian: its parts in order, the texts to type, the place
// in a list, the address that it starts with, and the passwords, which are kept out of everything that is
// stored or shown. No browser API here.

// The marks of a list are no words: "1. Open the news\n2. Click More", "1. Open the news. 2. Click More".
const inLines = goal => { // "1. Search for cats 2. Open the first result"
  if (/^\s*1[.)]\s/.test(goal)) for (let n = 2, m; n < 30 && (m = new RegExp(`\\s+${n}[.)]\\s+(?=\\p{L})`, 'u').exec(goal)); n++) goal = `${goal.slice(0, m.index)}\n${goal.slice(m.index + m[0].length)}`;
  return goal;
};
const unlisted = goal => inLines(goal).replace(/(^|\n|[.!?;,]\s)[^\S\n]{0,9}(?:\d{1,2}[.)]|[-–—•*])\s{1,9}(?=\S)/g, '$1');
// Typographic quotes are quotes: phones and editors put them in by themselves. Quotes inside quotes stay in
// the text. A new line starts a new part, and inside quotes it is a space.
export const plainQuotes = goal => unlisted(goal)
  .replace(/"[^"]*"|«(?:[^«»]|«[^«»]*»)*»|„[^„“”]*[“”]|“[^“”]*”|[“”„‟«»]/g, q => (q.length > 1 ? `"${q.slice(1, -1).replace(/"([^"]*)"/g, '“$1”').replace(/"/g, '”')}"` : '"'))
  .replace(/"[^"]*"|(?<![\p{L}\p{N}])'(?![nr]')([^'"\n]+)'(?![\p{L}\p{N}])/giu, (q, one) => (one ? `"${one}"` : q)).replace(/"[^"]*"/g, q => q.replace(/\s+/g, ' ')).trim()
  .replace(/:[ \t]{0,9}[\n\r\u2028\u2029]+\s*/g, ': ').replace(/[\s,;]*[\n\r\u2028\u2029]+\s*/g, '; ').replace(/\s+/g, ' ');
// The rules below see \u0001n\u0001 for the n-th quoted text.
const hide = s => { const quotes = []; return { plain: s.replace(/"[^"]*"/g, q => `\u0001${quotes.push(q) - 1}\u0001`), back: x => x.replace(/\u0001(\d+)\u0001/g, (_, i) => quotes[i]) }; };
const re = (text, flags = 'iu') => new RegExp(text, flags);

// ---------- Parts ----------
const POLITE = /^(?:(?:please|now|can you|could you|i want (?:you )?to|i(?:['’]d| would) like (?:you )?to|i need (?:you )?to|help me(?: to)?|let['’]s|пожалуйста|теперь|можешь|можете|мне (?:нужно|надо)|нужно|надо|(?:я )?хочу|помоги(?:те)?(?: мне)?)[\s,]+)+/iu;
const direct = part => part.replace(POLITE, '');
// Words that start an action.
const DO = re(`^(?:${`
  open click press hit tap push type enter write fill search find look google go visit navigate scroll select choose pick tick check uncheck untick mark unmark turn switch toggle enable disable set put add insert paste remove delete clear erase save send submit post publish share close dismiss log sign play watch pause resume sort filter show hide read create make change rename replace edit update use copy move drag start stop run buy order pay book reserve archive star pin like follow unfollow subscribe unsubscribe join leave download upload attach import export print reply answer comment return come confirm cancel skip continue proceed finish apply accept agree decline reject allow expand collapse view see compare zoom refresh reload undo redo reset restore wait get take bring tell list translate install call invite assign approve merge fork clone vote rate review report register
  открой открыть нажми нажать кликни кликнуть тапни введи ввести напиши написать впиши вписать запиши записать вставь вставить заполни заполнить найди найти поищи ищи искать загугли посмотри посмотреть покажи показать перейди перейти зайди зайти войди войти иди вернись вернуться выйди выйти прокрути прокрутить пролистай листай выбери выбрать отметь отметить сними снять поставь поставить включи включить выключи выключить отключи отключить установи установить укажи указать задай добавь добавить положи положить убери убрать удали удалить сотри стереть очисти очистить сохрани сохранить отправь отправить пошли опубликуй опубликовать поделись закрой закрыть отсортируй отсортировать сортируй отфильтруй скрой скрыть прочитай прочти прочитать создай создать сделай сделать измени изменить поменяй поменять смени сменить замени заменить переименуй исправь отредактируй обнови обновить используй скопируй скопировать перетащи перемести запусти запустить останови купи купить закажи заказать оформи оформить оплати оплатить забронируй архивируй закрепи лайкни подпишись подписаться отпишись скачай скачать загрузи загрузить прикрепи распечатай ответь ответить подтверди подтвердить отмени отменить пропусти продолжи заверши завершить примени применить прими принять отклони разреши разверни сверни раскрой сравни увеличь уменьши переведи подожди дождись проверь проверить зарегистрируйся авторизуйся позвони пригласи назначь повтори`.trim().split(/\s+/).join('|')})(?:те|ся|сь|тесь)?(?![\\p{L}-])`);
const TYPE = '(?:type|enter|write|введи(?:те)?|ввести|напиши(?:те)?|написать|впиши(?:те)?|вписать)', IN = '(?:in|into|в|во)';
const FIND = /^(?:search|google|look\s+up|find(?!\s+out)(?:\s+me)?|найди(?:те)?|найти|поищи(?:те)?|ищи(?:те)?|искать|загугли(?:те)?)(?!\p{L})/iu;
const TYPES = re(`^${TYPE}(?!\\p{L})`);
// Cuts the goal at commas, conjunctions and sentence ends outside quotes. A piece that continues a name
// or a text stays with it: "Search for Paris, France", "Terms and Conditions", "St. Petersburg".
const CUT = /(\s*(?:,(?!\d)\s*(?:(?:and|а|и)\s+)?(?:(?:then|потом|затем)\s+)?|\s(?:and|и)\s+(?:(?:then|потом|затем)\s+)?|\sthen\s+|\s(?:а\s+)?(?:потом|затем)\s+|;\s*|[.!?]\s+(?:(?:and|а|и)\s+)?(?:(?:then|потом|затем)\s+)?(?=\S))\s*)/i;
export function splitGoal(goal) {
  const { plain, back } = hide(goal), cut = plain.split(CUT), parts = []; // the odd entries are the separators
  for (let k = 0; k < cut.length; k += 2) {
    const text = cut[k].replace(/^(?:потом|затем|then)\s+/i, '').replace(/\s(?:please|пожалуйста)[.!]*$/i, '').trim(), between = cut[k - 1] ?? '', last = parts.at(-1);
    if (!text || /^(?:please|first|now|hi|hello|hey|thanks|thank you|пожалуйста|сначала|привет|здравствуй(?:те)?|добрый день|спасибо|а|и)[.!]*$/i.test(text)) continue;
    const before = last && direct(last), open = before && !before.includes('\u0001') && (FIND.test(before) || TYPES.test(before)); // its text has no quotes to end it
    // "Law and Order", "Война и мир": one more word of a title
    const pair = open && /^\s(?:and|и)\s+$/i.test(between) && /^\p{L}+$/u.test(text) && (DO.test(text) ? /^\p{Lu}/u.test(text) && /\s\p{Lu}\S*$/u.test(last) : /^\S+\s+(?:\S+\s+)?\p{Lu}/u.test(before));
    const names = (open && /^(?:the|an?)\s+\p{Lu}/u.test(text)) || /^\p{Lu}/u.test(text) && (open || (/\s(and|и)\s/i.test(between) && /(^|\s)\p{Lu}\S*$/u.test(last ?? ''))), verb = /^\p{L}+$/u.test(before ?? ''); // "Найди, как пишется …"
    if (last && (pair || !DO.test(direct(text)) && (/[.!?]/.test(between) || /^\p{N}/u.test(text) || names || verb))) parts[parts.length - 1] += between + text;
    else parts.push(text);
  }
  return parts.length ? parts.map(back) : [goal];
}

// ---------- Texts to type ----------
// Quoted strings and e-mail addresses, and in a part without them what follows a word such as "search
// for" or "type". The name of a field is not a text: 'type Ana into "Name"' gives Ana. A part that clicks
// types nothing.
const CLICKS = /^(?:click|press|tap|hit|нажми(?:те)?|нажать|кликни(?:те)?|кликнуть)(?!\p{L})/iu;
const PLACE = /(?<!\p{L})(?:in|into|to|on|в|во|на)\s+(?:the\s+)?(?:(?:field|box|section|category|поле|строку|графу|раздел\p{L}*)\s+)?\u0001\d+\u0001/giu;
const INTO = re(`^${TYPE}\\s+(?!${IN}\\s)(.+?)\\s+${IN}\\s+.+$`); // type X into the field
const WITH = /^(?:fill(?:\s+(?:in|out))?|заполни(?:те)?)\s+.+?\s+(?:with|значением|текстом)\s+(.+)$/iu; // fill the field with X
const TO = /^(rename|change|replace|set|update|переименуй|замени|измени|поменяй|смени|установи|поставь)(?:те)?\s+(.+?)\s+(?:to|with|на|в)\s+(.+)$/iu; // change the field to X
const FIELD_FIRST = re(`^${TYPE}\\s+${IN}\\s+(?:(?:the|поле|строку|окно)\\s+)*\\S+\\s+(?:(?:field|box|поле|строку)\\s+)?(.+)$`); // type into the field X
const CALLED = /\s(?:called|named|titled|with the (?:name|title)|под названием|с названием|с именем)\s+(.+)$/iu;
const LOGIN = /(?:(?:sign|log)[ -]?in\s+as|вой(?:ди(?:те)?|ти)\s+(?:как|под(?:\s+(?:именем|логином))?)|(?:^|[(.:]\s*)(?:login|user ?name|логин)(?:\s+is|\s*[:=-])?)\s+(?!(?:and|or|и|или|an?|the)\s)([^\s,;)]+)/iu;
const NEW = /^(?:create|add|make|создай|добавь|сделай)(?:те)?\s+(?:(?:an?|the|new|новую|новый|новое)\s+)*(?:task|to-?do|note|folder|list|file|event|reminder|задачу|дело|заметку|папку|список|файл|событие|напоминание)\s+(.+)$/iu;
// "the status of order 204815", "по слову Safari": a long number or a word that the goal calls so
const NAMED = /(?<!\p{L})(?:(?:order|number|zip(?:\s+code)?|postcode|заказ\p{L}*|номер\p{L}*|числ\p{L}*|индекс\p{L}*|артикул\p{L}*)\s+(?:(?:number|номер)\s+)?[№#]?|[№#])\s?(\d[\d-]{2,})(?![\p{L}\d.,]*\d)|(?<!\p{L})(?:(?:by|for|with|containing)\s+the\s+(?:word|term)|по\s+слову|со\s+словом)\s+([\p{L}\d-]{2,})/iu;
const VALUE = /^[\d$€£₽]|^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i; // a number or a date is typed, "dark" is chosen
const SITE = /^(?:(?:on|in|в|на)\s+)?(?:the|this|my|our|\S+\.\w+|google|youtube|wikipedia|github|amazon|reddit|(?:этом )?сайте|поиске|гугле|яндексе|википедии|интернете|ютубе)(?!\p{L})/iu;
// "Search Hacker News for Rust", but "search cats for sale"
function searched(part) {
  const rest = part.replace(FIND, '').replace(/^\s*[:,]?\s*/, ''), m = /^((?!for\b)\S.*?\s+)?for\s*:?\s+(.+)$/i.exec(rest);
  if (/^search/i.test(part) && m && (!m[1] || SITE.test(m[1]) || /^\p{Lu}/u.test(m[1]))) return m[2].replace(/^(?:the|an?)\s+/, '');
  return rest.replace(/^(?:в|на)\s+(?:(?:этом )?сайте|поиске|гугле|яндексе|википедии|интернете|ютубе)\s+/i, '').replace(/^(?:the|an?)\s+/, '');
}
const given = text => [...text.matchAll(/"([^"]+)"|([^\s"(<]+@[^\s"]+\.\w+)/g)].map(m => m[1] || m[2]);
function textsIn(whole) {
  const part = direct(whole);
  if (CLICKS.test(part)) return [];
  const { plain, back } = hide(part), holds = s => /\u0001|\S@\S/.test(s ?? '');
  const into = (INTO.exec(plain) ?? WITH.exec(plain))?.[1], to = TO.exec(plain), without = plain.replace(PLACE, ' ');
  const from = into ?? (to && /\u0001/.test(to[3]) ? to[3] : holds(without) ? without : plain);
  const named = to && holds(to[2]) && !holds(to[3]); // change "Name" to Ana
  if (holds(from) && (!into || holds(into)) && !named) return given(back(from));
  const made = NEW.exec(plain)?.[1];
  const raw = into ?? (FIND.test(plain) ? searched(plain) : FIELD_FIRST.exec(plain)?.[1] ?? (TYPES.test(plain) ? plain.replace(TYPES, '')
    : to && (named || /^(?:rename|переименуй)/i.test(to[1]) || VALUE.test(to[3])) ? to[3] : CALLED.exec(plain)?.[1] ?? LOGIN.exec(plain)?.[1] ?? (/^\p{Lu}/u.test(made ?? '') ? made : '')));
  const text = back(raw).trim().replace(/[.!?]+$/, '');
  // "write a review", "enter my name", "write to Ana": no text
  if (!text) { const m = NAMED.exec(plain); return m ? [m[1] ?? m[2]] : []; }
  return !FIND.test(plain) && /^(?:my|your|the|an?|to|мо[йяёе]|мою|сво[йяёе]|свою)\s/i.test(text) ? [] : [text];
}
export const textsOf = goal => [...new Set(splitGoal(goal).flatMap(textsIn))];

// Without quotes a search field may need only a piece of the phrase: "find the crate serde", "show the
// weather in Bergen". The pieces of each such part, and the phrase itself when the part says "find"; the
// model picks one of them, and only for a search field (planner.js).
const SHOW = /^(?:show|check|see|get|tell|what|how|where|when|who|which|compare|read|покажи(?:те)?|показать|узнай(?:те)?|узнать|проверь(?:те)?|проверить|посмотри(?:те)?|посмотреть|какая|какой|какие|какое|сколько|где|когда|как|сравни(?:те)?|прочитай(?:те)?)(?!\p{L})/iu;
const LINK = /\s+(?:of|for|in|about|on|at|to|from|near|by|для|в|во|про|о|об|на|по|из|от|с|со|у)\s+(?:(?:the|an?)\s+)?/giu;
const PIECES = 6;
function piecesIn(whole) {
  const part = direct(whole).replace(/[.!?]+$/, ''), find = FIND.test(part);
  if (/"|\S@\S/.test(part) || !(find || SHOW.test(part))) return [];
  const phrase = find ? searched(part) : part, links = [...phrase.matchAll(LINK)], ends = [...links.map(m => m.index), phrase.length];
  const starts = links.map(m => m.index + m[0].length), pieces = [];
  for (const [k, start] of starts.entries()) for (const end of ends.slice(k + 1).reverse()) pieces.push(phrase.slice(start, end));
  if (find) pieces.unshift(phrase, ...ends.slice(0, -1).map(end => phrase.slice(0, end)));
  if (find) pieces.push(/\S+$/.exec(phrase)?.[0]);
  return [...new Set(pieces.filter(Boolean))].slice(0, PIECES);
}
export const piecesOf = goal => splitGoal(goal).map(piecesIn).filter(list => list.length);

// ---------- The place in a list ----------
// "The second result", "третье письмо", "the 7th message": its number, or 0.
const ORDINALS = [/\bfirst\b|(^|\s)перв(ый|ая|ое|ую|ого|ой)(?=\s|$)/i, /\bsecond\b|(^|\s)втор(ой|ая|ое|ую|ого)(?=\s|$)/i, /\bthird\b|(^|\s)трет(ий|ья|ье|ью|ьего|ьей)(?=\s|$)/i, /\bfourth\b|(^|\s)четв[её]рт(ый|ая|ое|ую|ого|ой)(?=\s|$)/i, /\bfifth\b|(^|\s)пят(ый|ая|ое|ую|ого|ой)(?=\s|$)/i];
const NTH = /(?<![\p{L}\p{N}])(\d{1,2})(?:st|nd|rd|th|-?(?:й|я|е|ю|го|му|ый|ий|ой|ая|ое|ую))\s+(?:result|item|link|entry|row|book|video|message|e?mail|post|article|story|product|issue|comment|card|option|результат|ссылк|запис|книг|видео|сообщ|письм|стать|нов|товар|строк|пункт|коммент)/iu;
const NO_PLACE = /\b(?:first|second|third)(?:-\p{L}+|\s+(?:name|aid|class|time|hand|party|world war|lady)\b)|(?<!\p{L})(?:перв|втор|трет)\p{L}*\s+(?:миров|помощ|очеред|раз(?!\p{L})|дел)\p{L}*|(?<!\bthe)\s+first[.!]?$/giu, BEGIN = /^(?:first|second|third)(?:ly)?[\s,:]+/i;
export const ordinalOf = text => {
  let plain = direct(text.replace(/"[^"]*"/g, '')).replace(NO_PLACE, ' ');
  if (BEGIN.test(plain) && DO.test(plain.replace(BEGIN, ''))) plain = plain.replace(BEGIN, ''); return ORDINALS.findIndex(r => r.test(plain)) + 1 || Number(NTH.exec(plain)?.[1] ?? 0); };

// ---------- The address ----------
// The address that a goal starts with: "Open wikipedia.org and find Lake Baikal" gives
// { url: 'https://wikipedia.org/', rest: 'find Lake Baikal' }, or null when it starts with something else.
// A name with a dot is an address when it has a scheme, "www." or a usual ending, so "open README.md" is none.
const ENDINGS = 'com|org|net|edu|gov|info|biz|io|ai|app|dev|co|me|tv|gg|xyz|site|online|shop|store|blog|wiki|page|cloud|tech|news|eu|us|uk|ca|au|nz|in|jp|cn|kr|br|mx|de|at|ch|fr|be|nl|lu|it|es|pt|pl|cz|sk|hu|ro|bg|gr|se|no|fi|dk|is|ie|lt|lv|ee|ua|by|kz|uz|ge|am|az|tr|il|ru|su|рф|рус|москва|дети|онлайн|сайт';
const START = new RegExp(String.raw`^\s*(?:open|go\s+to|visit|navigate\s+to|откр(?:ой(?:те)?|ыть)|пере(?:йди(?:те)?|йти)\s+(?:на|в)|за(?:йди(?:те)?|йти)\s+(?:на|в))\s+(?:(?:please|пожалуйста)\s+)?(?:(?:the\s+)?(?:web\s?site|site|page)\s+|(?:сайт|страницу)\s+)?["“”„‟«]?((?:https?:\/\/|www\.)[^\s"“”„‟«»]+|(?:[\p{L}\d](?:[\p{L}\d-]*[\p{L}\d])?\.)+(?:${ENDINGS})(?::\d+)?(?:[\/?#][^\s"“”„‟«»]*)?)["“”‟»]?(?=$|[\s,;!]|\.(?![\p{L}\d]))`, 'iu');
const HELLO = /^(?:(?:hi|hello|hey|привет|здравствуй(?:те)?|добрый день|first|сначала)(?!\p{L})[\s,.!]*)+/iu;
export function leadingAddress(whole) {
  const goal = unlisted(whole.trim()).replace(HELLO, '').replace(POLITE, '').replace(HELLO, '');
  const m = START.exec(goal);
  if (!m) return null;
  const text = m[1].replace(/[.,;!?)]+$/, ''), end = m[0].length - (m[0].length - m[0].lastIndexOf(m[1]) - text.length);
  let url;
  try { url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`); } catch { return null; }
  const rest = goal.slice(end).replace(/^["“”‟»]?\s*(?:[,;.!]\s*)?(?:(?:and|а|и)\s+)?(?:(?:then|потом|затем)\s+)?/i, '').trim();
  // "Open example.com in a new tab" and "open example.com settings" are something else
  if (/^(?:in|on|with|as|в|во|на|с|как)\s/i.test(rest) || (rest && !/^\s*(?:["“”‟»]?\s*[,;.!\n]|["“”‟»]?\s+(?:and|then|и|а|потом|затем)\s)/i.test(goal.slice(end)))) return null;
  return { url: url.href, rest: /^(?:please|пожалуйста|thanks|thank you|спасибо)[.!]*$/i.test(rest) ? '' : rest };
}

// ---------- Passwords ----------
// The passwords and card numbers in a goal. The planner types them only into fields for them (planner.js),
// and where a goal or a line is kept or shown, HIDDEN stands in their place (data.js).
export const HIDDEN = '•••';
const SECRET = /(?<!\p{L})(?:passw\w*|passcode|passphrase|pwd|парол\p{L}*|pin[ -]?code|пин[ -]?код\p{L}*|cv[vc]2?)(?!\p{L})/iu;
// The name of a field in quotes is a word like any other: 'into "Password"', 'в поле "Повторите пароль"'.
const SECRET_FIELD = /^(?:(?:your|new|old|current|confirm|repeat|re-?enter|enter|ваш|новый|старый|текущий|введите|повторите|подтвердите)\s+){0,2}(?:password|passcode|passphrase|pin(?: code)?|cv[vc]2?|парол[ья]|пин[ -]?код)(?:\s+again|\s+ещё раз)?$/iu;
// What starts the next thing to fill in: a text after it is no password.
const OTHER = /(?<!\p{L})(?:as|user\w*|login|name|e-?mail|phone|логин\p{L}*|им(?:я|ени|енем)|почт\p{L}*|телефон\p{L}*|как|под)(?!\p{L})/iu;
const CLAUSE = /((?<![:=])[ \t]{0,9}[\n\r\u2028\u2029]\s*|\s*[,;]\s+|\.\s+|(?<=[!?])\s+(?:(?:and|then|и|потом|затем)\s+)?|\s+(?:and|then|и|потом|затем)\s+)/iu; // "Summer26! and save": the mark belongs to the password
// A word after "password" that is no password: "the password settings".
const PLAIN = /^(?:fields?|box|settings?|page|manager|reset|section|tab|menu|again|change|recovery|options?|hints?|link|button|form|screen|to|for|in|on|is|not|required|wrong|correct|пол\p{L}*|настройк\p{L}*|раздел\p{L}*|страниц\p{L}*|снова|ещё|еще|от|к|для|в|на)$/iu;
const QUOTE = '\u0001\\d+\u0001', FILL = '(?:type|enter|use|put|write|введи(?:те)?|впиши(?:те)?|напиши(?:те)?|используй(?:те)?|укажи(?:те)?)', FOR = '(?:into|in|as|for|в|во|как|для)';
// The password after the word: "password: X", "password is X", "password field with X", "set the password to X".
const SIGN = re('^(?:\\s+(?:field|box|(?:for|from|of|от|к|для)(?:\\s+[^\\s:=]+){1,3}?))?\\s*(?:is|это|with|to|на|:|=|-|–|—)\\s*(\\S+)$');
const LAST = re('^\\s+(?:for|from|of|от|к|для)(?:\\s+[^\\s:=]+){1,3}?\\s+(?=\\S*\\d)(\\S+)$'); // "пароль от почты X1"
const NEXT = /^\s+(\S+)(?:\s+(?:to|for|чтобы|для)\s.*)?$/iu;
const LEAD = re(`(?:^|\\s)(?:with|using|by|с|со|${FILL})(?:\\s+(?:the|my|a|this|мой|моим|этот))?\\s*$|^\\s*(?:the|my|a|мой)?\\s*$|(?:^|\\s)${FILL}\\s+${FOR}\\s+(?:(?:the|поле|строку)\\s+)?$`);
// ... or before it: "type X into the password field"
const BEFORE = re(`(?:^|\\s)${FILL}\\s+(.+?)\\s+${FOR}\\s+(?:\\S+\\s+){0,3}$`), QUOTED_BEFORE = re(`(${QUOTE})\\s+${FOR}\\s+(?:\\S+\\s+){0,3}$`);
const SHORT = /(?<!\p{L})(?:(?:(?:pass|пасс)\s*[:=]|(?:pw|passw(?:or)?d|pwd|парол(?:ь|ем|я))\s*[:=]?)\s+(?:(?=\S*[\d\P{L}])(\S+)$|(?=\S*\d)(\S+)(?=\s))|(?:pin|пин|cv[vc]2?)(?!\p{L})\D{0,6}(\d{3,8})(?!\d))/iu;
// 'Sign in as "ana" with "hunter2"': the second of two texts, though nothing calls it a password.
const PAIR = re(`((?:(?:sign|log)[ -]?in|вой(?:ди(?:те)?|ти)|авторизуй(?:ся|тесь)|залогинь(?:ся|тесь))\\s+(?:(?:as|with|using|как|с|под)\\s+)?(?:${QUOTE}|\\S+@\\S+)\\s*(?:,|/|:|\\s(?:(?:and|with|using|и|с)\\s)?)\\s*(?:(?:with|using|с)\\s+)?)(${QUOTE})`);
// 15 to 19 digits that pass the check of card numbers
const CARD = /(?<!\d)\d(?:[ -]?\d){14,18}(?!\d)/g;
export const isCard = s => /^(?:3[47]\d{13}|\d{16,19})$/.test(s.replace(/[ -]/g, '')) && [...s.replace(/\D/g, '')].reverse().reduce((n, d, i) => n + (i % 2 ? (d * 2 > 9 ? d * 2 - 9 : d * 2) : +d), 0) % 10 === 0;

// Takes the secrets out of a goal: { found: [text], hidden: the goal with HIDDEN in their place }.
function scan(goal) {
  const quotes = [], marks = [], found = [];
  const plain = goal.replace(/"([^"]*)"|[“”„‟«]([^"“”„‟«»]*)["“”‟»]/g, (q, plain, curly) => {
    const text = plain ?? curly;
    if (!SECRET_FIELD.test(text.trim())) return `\u0001${quotes.push(q) - 1}\u0001`;
    marks.push(q[0], q.at(-1));
    return `\u0002${text}\u0002`;
  });
  const bare = s => s.replace(/\u0002/g, '');
  const take = text => { // a hidden quote, or a word as it is
    const i = re(`^${QUOTE}$`).test(text) ? Number(text.slice(1, -1)) : -1;
    if (i < 0) { const [, word, end] = (text.includes('(') ? /^(.+?)([.,;’']*)$/ : /^(.+?)([.,;)’']*)$/).exec(text); found.push(word.replace(/^[‘'(]/, '')); return HIDDEN + end; }
    found.push(quotes[i].slice(1, -1));
    quotes[i] = quotes[i][0] + HIDDEN + quotes[i].at(-1);
    return text;
  };
  const clause = part => {
    const m = SECRET.exec(part);
    if (m) {
      const before = part.slice(0, m.index), after = part.slice(m.index + m[0].length), named = after.split(OTHER)[0].match(re(QUOTE, 'gu'));
      if (named) { named.forEach(take); return part; }
      const quoted = QUOTED_BEFORE.exec(bare(before));
      if (quoted) { take(quoted[1]); return part; }
      const next = SIGN.exec(bare(after))?.[1] ?? LAST.exec(bare(after))?.[1] ?? (LEAD.test(bare(before)) ? NEXT.exec(bare(after))?.[1] : undefined);
      if (next && !PLAIN.test(next)) return part.slice(0, m.index + m[0].length) + after.replace(next, () => take(next));
      const typed = BEFORE.exec(bare(before))?.[1];
      if (typed && !typed.includes('\u0001')) return before.replace(typed, () => take(typed)) + m[0] + after;
    }
    if (FIND.test(direct(part))) return part; // "Search for PIN 1234 meaning"
    return part.replace(SHORT, (all, a, b, c) => all.replace(a ?? b ?? c, () => take(a ?? b ?? c)));
  };
  let hidden = plain.split(CLAUSE).map((part, k) => (k % 2 ? part : clause(part))).join('');
  if (!found.length) hidden = hidden.replace(PAIR, (_, lead, text) => lead + take(text));
  hidden = hidden.replace(/\u0001(\d+)\u0001/g, (_, i) => quotes[i]).replace(/\u0002/g, () => marks.shift()).replace(CARD, n => (isCard(n) ? (found.push(n), HIDDEN) : n));
  return { found: [...new Set(found)].filter(x => x && x !== HIDDEN), hidden };
}
export const secretsOf = goal => scan(goal).found;
export const hideSecrets = goal => scan(goal).hidden;
