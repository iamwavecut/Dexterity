// The controls that need the person's permission: they delete, pay, send, publish, sign or give something
// away. English and Russian in full, the main words also in German, French, Spanish, Italian, Portuguese,
// Polish, Dutch and Ukrainian. No browser API here.
const any = (...lists) => lists.flat().join('|');
const latin = (...words) => `\\b(?:${any(words)})\\b`, cyrillic = (...words) => `(?<!\\p{L})(?:${any(words)})(?!\\p{L})`, whole = (...words) => `^(?:${any(words)})$`;
const MY = '(?:my |your |this |the |all |an? )?', PLAN = '(?:free )?(?:subscription|membership|plan|trial)';
const DEAL = `(?:orders?|bookings?|reservations?|appointments?|trips?|rides?|flights?|tickets?|payments?|transfers?|requests?|invitations?|invites?|meetings?|events?|services?|accounts?|deliver(?:y|ies)|registrations?|visits?|class(?:es)?|stays?|pickups?|purchases?|rentals?|sessions?|withdrawals?|contracts?|policy|cards?|seats?|rooms?|loans?|(?:auto-?)?renewal|${PLAN})`;
export const RISKY = new RegExp(any(
  latin('delete', 'remove', 'erase', 'wipe', 'purge', 'destroy', 'truncate', 'drop (?:table|database)', 'uninstall', 'revoke', 'terminate', 'unsubscribe', 'deactivate',
    `(?:cancel|end) ${MY}${DEAL}`, `(?:close|disable|pause) ${MY}account`, 'pay', 'buy', 'purchase', 'donate', 'withdraw', 'renew', 'top up', 'add funds', 'check ?out', '(?:proceed|go|continue) to payment',
    'order now', `place ${MY}(?:order|bid)`, 'bid now', 'bet now', 'book now', 'rent now', `complete ${MY}(?:order|purchase|booking|payment)`, `start ${MY}${PLAN}`, 'upgrade (?:to|plan|now)',
    'send', 'publish', 'submit', 'post', 'transfer', 'factory reset', 'reset (?:all|settings|account)', 'reset to \\w+', 'move to (?:the )?(?:trash|bin)', 'discard (?:all |my |your |the )?(?:changes?|drafts?)',
    'leave (?:the )?(?:group|server|team|channel|organi[sz]ation)', 'make (?:it |this )?public', '(?:log|sign) out (?:everywhere|(?:of|from|on) all)'),
  '^(?:yes|confirm)\\b', '^да(?!\\p{L})',
  cyrillic('удалить', 'стереть', 'уничтожить', 'оплатить', 'купить', 'заказать', 'оформить', 'отправить', 'послать', 'опубликовать', 'разместить', 'отписаться', 'пожертвовать', 'подтвердить', 'подтверждаю',
    'заблокировать', 'деактивировать', 'пополнить', 'списать', 'продлить', 'покинуть', 'отозвать', 'отвязать', 'записаться',
    '(?:отменить|отмена) (?:подписк|заказ|брон|запис|оплат|плат[её]ж|поездк|перевод|доставк|покупк|встреч|визит|билет|при[её]м|регистрац|заявк|рейс|аренд)\\p{L}*',
    'отказаться от (?:подписк|услуг|заказ|участ)\\p{L}*', 'сбросить (?:настройк|парол|вс[её])\\p{L}*', '(?:закрыть|отключить) (?:сч[её]т|карту|аккаунт|профиль|вклад|договор)', 'расторгнуть', 'взять (?:кредит|за[йё]м)', 'инвестировать', 'вывести (?:средства|деньги)', 'снять (?:деньги|наличные)',
    'подать (?:заяв|жалоб|объявл)\\p{L}*', 'выйти из (?:групп|чат|канал|команд|сообществ)\\p{L}*', 'переместить в корзину', 'сделать ставку', '(?:перейти|приступить) к (?:оплате|оформлению)',
    'завершить (?:заказ|покупку|оформление|оплату|бронирование|поездку|аренду)', 'подключить (?:тариф|подписку|услугу)', 'предоставить доступ'),
  cyrillic('löschen', 'kaufen', '(?:zahlungspflichtig )?bestellen', 'bezahlen', '(?:ab)?senden', 'abschicken', 'veröffentlichen', 'überweisen', 'kündigen', // German
    'supprimer', 'acheter', '(?:valider|commander) et payer', 'passer (?:la |ma )?commande', 'envoyer', 'publier', 'résilier', 'eliminar', 'borrar', 'comprar', 'pagar', 'enviar', 'publicar', 'transferir', '(?:realizar|finalizar) (?:el |a )?(?:pedido|compra)', // French, Spanish, Portuguese
    'excluir', 'apagar', 'elimina', 'acquista', 'invia', 'pubblica', 'disdici', 'usuń', 'kup(?:uję)?', 'zapłać', 'zamawiam', 'zamów', 'wyślij', 'opublikuj', 'verwijderen', 'kopen', 'betalen', 'verzenden', 'versturen', // Portuguese, Italian, Polish, Dutch
    'видалити', 'купити', 'оплатити', 'сплатити', 'замовити', 'надіслати', 'відправити', 'опублікувати', 'переказати')), 'iu'); // Ukrainian
// These words commit something on a button, but a link with them is mostly a title.
const THING = '(?:table|appointment|flights?|room|ride|tickets?|hotel|seats?|stay|visit|car|taxi|trip|tour|class|lesson|session|slot)';
const RISKY_BUTTON = new RegExp(any(
  latin('cancel \\w+', 'confirm', 'accept', 'agree', 'subscribe', 'merge', 'reply', 'comment', 'reserve', 'register', 'sign up', `create ${MY}account`, 'empty \\w+', 'clear (?:all|history|cart|basket|data|browsing data|chat|conversation)', 'authori[sz]e', 'approve', 'unlink', 'sell', 'deposit',
    '(?:allow|grant) access', 'consent', 'allow (?:all|cookies|selection)', 'report (?:user|spam|abuse)', `sign ${MY}(?:document|contract|petition|agreement)`, `book ${MY}${THING}`, 'adopt and sign', 'sign (?:now|and)', 'shut ?down', 'power off', 'format (?:the )?(?:disk|drive|card|storage)', '(?:disable|turn off) (?:2fa|mfa|two-\\w+)', `(?:release|issue|refund) ${MY}(?:payment|funds|refund|money)`, '(?:get|go) (?:premium|pro|plus)', `(?:take|get) ${MY}loan`, 'invest', 'pledge', '(?:ban|kick|block) (?:user|member|contact|number|card)', 'reset password'),
  whole('allow(?: once)?', 'always allow', 'grant', 'order(?: it| online| for)?', 'pre-?order(?: now)?', 'block', 'trash(?: (?:can|bin|icon|button))?', 'bin', 'upgrade', 'discard(?: all)?', 'leave', 'install(?: app)?', 'vote(?: now)?', 'bet', 'trade', 'swap', 'rent(?: it| hd| sd| 4k| for)?', 'book(?: it| for)?', 'tweet', 'repost', 'retweet', 'call now', 'apply now', 'easy apply',
    'go live', 'give now', 'redeem', 'claim', 'overwrite', 'replace all', 'deploy(?: now| to \\w+)?', 'roll ?back', 'force push', 'sign', 'ban', 'refund', 'commander', 'payer', '(?:compra|paga)(?: ora)?'),
  'очистить \\p{L}+', 'ответить', 'перевести', 'подписаться', 'комментировать', 'оставить (?:заявк|отзыв|коммент|сообщен)', 'принять', 'принима', 'соглас', 'соглаша', 'зарегистр',
  'бронирова', 'разрешить', 'авторизовать', 'одобрить', 'удалени[ея]', 'продать', 'подписать(?!ся)', '^(?:к )?оплат[ае]$', 'заводск', '^перевод (?:средств|денег)', '^(?:репост|проголосовать|голосовать|позвонить|обменять|пожаловаться|отписка|забанить|расторгнуть|повторить (?:плат[её]ж|заказ))$', '^вызвать',
  cyrillic('entfernen', 'buchen', 'abonnieren', 'bestätigen', 'akzeptieren', 'zustimmen', 'effacer', 'réserver', 's[\'’]abonner', 'confirmer', 'accepter', 'reservar', 'suscribirse', 'confirmar', 'aceptar', 'aceitar', 'prenota', 'abbonati', 'conferma', 'accetta', 'zarezerwuj', 'potwierdź', 'akceptuję', 'boeken', 'bevestigen', 'accepteren', 'підтвердити', 'забронювати', 'прийняти', 'погоджуюс[ья]')), 'iu');
// Whole names with such a word that change nothing of value. "Delete" is never one of them.
const HARMLESS = new RegExp(whole('(?:clear|remove|reset) (?:all |the )?(?:\\w+ )?(?:filters?|search|zoom|sorting|selection)', '(?:clear (?:all )?|remove )formatting', 'undo(?: .*)?', '(?:purchase|pay|payment|order) (?:history|dates?|stubs?|methods?|status|details)',
  'purchase orders?', 'publish(?:ed|ing)? date', '(?:blog|new|next|previous) posts?', 'read (?:the )?(?:full )?post', 'check ?out (?:our|this) .*', 'hide comments?', 'sort by .*', 'cancel (?:search|reply|comment|edit(?:ing)?|upload|download|selection|changes)', 'submit search', 'merge cells',
  '(?:очистить|сбросить|убрать|снять) (?:все )?(?:фильтры?|поиск|выделение|пол[ея]|форматирование)', 'перевести (?:на \\p{L}+кий|страниц|текст|стать|сообщ|коммент|описан).*'), 'iu');
// A button or a menu entry is risky by any word of its name, a link only by its first one: links are
// titles too ("How to delete a file"). An icon before the word does not count, and for the words that must
// stand alone neither do an arrow, dots, a count or a price after it: "🛒 Order · $24.50", "Leave…".
const words = name => name.replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, '').replace(/_/g, ' '); // "delete_forever" of an icon font, a soft hyphen
const first = name => name.replace(/^[^\p{L}\p{N}"“„«‘']+/u, '').replace(/^permanently /i, '');
const alone = name => first(name).replace(/(?:\s*[·•|–—-]?\s*(?:[$€£₽¥]\s?[\d.,\s]*\d|\d[\d.,\s]*\s?(?:[$€£₽¥]|usd|eur|руб\.?)|\(\d+\)))?[^\p{L}\p{N}]*$/iu, '');
const AGREE = /^(?:yes,?\s+)?(?:i|we)\s+(?:[\w,]+\s+){0,4}(?:agree|accept|consent|confirm)\b|^(?:я\s+)?(?:[\p{L},]+\s+){0,3}(?:соглас\p{L}*|принимаю|подтверждаю)(?!\p{L})/iu;
const BIN = /^\W*[🗑🚮]/u;
export const risky = c => {
  const name = words(c.name);
  if (HARMLESS.test(first(name))) return false;
  if (/^(button|menuitem|option)$/.test(c.role)) return RISKY.test(name) || RISKY_BUTTON.test(name) || RISKY_BUTTON.test(alone(name)) || BIN.test(name);
  if (c.role === 'switch') return !c.checked && RISKY.test(name); // it works at once
  if (c.role === 'checkbox') return !c.checked && AGREE.test(name);
  return c.role === 'link' && first(name).search(RISKY) === 0;
};
