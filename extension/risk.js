// The controls that need the person's permission: they delete, pay, send, publish, sign or give something
// away, in English and Russian. No browser API here.
const any = (...lists) => lists.flat().join('|');
const latin = (...words) => `\\b(?:${any(words)})\\b`, cyrillic = (...words) => `(?<!\\p{L})(?:${any(words)})(?!\\p{L})`;
const MY = '(?:my |your |this |the |an? )?', PLAN = '(?:subscription|membership|plan|trial)';
const DEAL = `(?:order|booking|reservation|appointment|trip|flight|ticket|payment|transfer|request|invitation|meeting|event|service|account|${PLAN})`;
export const RISKY = new RegExp(any(
  latin('delete', 'remove', 'erase', 'wipe', 'purge', 'destroy', 'truncate', 'drop (?:table|database)', 'uninstall', 'revoke', 'terminate', 'unsubscribe', 'deactivate',
    `(?:cancel|end) ${MY}${DEAL}`, `(?:close|disable|pause) ${MY}account`, 'pay', 'buy', 'purchase', 'donate', 'withdraw', 'renew', 'top up', 'add funds', 'check ?out', '(?:proceed|go|continue) to payment',
    'order now', `place ${MY}(?:order|bid)`, 'bid now', 'bet now', 'book now', 'rent now', `complete ${MY}(?:order|purchase|booking|payment)`, `start ${MY}(?:free )?${PLAN}`, 'upgrade (?:to|plan|now)',
    'send', 'publish', 'submit', 'post', 'transfer', 'factory reset', 'reset (?:all|settings|account)', 'reset to \\w+', 'move to (?:the )?(?:trash|bin)', 'discard (?:all |my |your |the )?(?:changes?|drafts?)',
    'leave (?:the )?(?:group|server|team|channel|organi[sz]ation)', 'make (?:it |this )?public', '(?:log|sign) out (?:of|from|on) all'),
  '^(?:yes|confirm)\\b', '^да(?!\\p{L})',
  cyrillic('удалить', 'стереть', 'уничтожить', 'оплатить', 'купить', 'заказать', 'оформить', 'отправить', 'послать', 'опубликовать', 'разместить', 'отписаться', 'пожертвовать', 'подтвердить', 'подтверждаю',
    'заблокировать', 'деактивировать', 'пополнить', 'списать', 'продлить', 'покинуть', 'отозвать', 'отвязать', 'записаться', '(?:отменить|отмена) (?:подписк|заказ|брон|запис|оплат|плат[её]ж|поездк|перевод)\\p{L}*',
    'отказаться от (?:подписк|услуг|заказ|участ)\\p{L}*', 'сбросить (?:настройк|парол|вс[её])\\p{L}*', '(?:закрыть|отключить) (?:сч[её]т|аккаунт|профиль|вклад)', 'вывести (?:средства|деньги)', 'снять (?:деньги|наличные)',
    'подать (?:заяв|жалоб|объявл)\\p{L}*', 'выйти из (?:групп|чат|канал|команд|сообществ)\\p{L}*', 'переместить в корзину', 'сделать ставку', '(?:перейти|приступить) к (?:оплате|оформлению)',
    'завершить (?:заказ|покупку|оформление|оплату|бронирование)', 'подключить (?:тариф|подписку|услугу)', 'предоставить доступ')), 'iu');
// These words commit something on a button, but a link with them is mostly a title.
const RISKY_BUTTON = new RegExp(any(
  latin('cancel \\w+', 'confirm', 'accept', 'agree', 'subscribe', 'merge', 'reply', 'comment', 'reserve', 'register', 'sign up', `create ${MY}account`, 'empty \\w+', 'clear all', 'authori[sz]e', 'approve', 'unlink', 'sell', 'deposit',
    '(?:allow|grant) access', 'consent', 'allow (?:all|cookies|selection)', 'report (?:user|spam|abuse)', `sign ${MY}(?:document|contract|petition|agreement)`),
  '^(?:allow|grant|order|pre-?order(?: now)?|block(?: user)?|trash(?: can| icon| bin)?|upgrade|discard|leave|install|vote|bet|trade|swap|rent|book|tweet|repost|retweet|call now|apply now|easy apply|go live|give now|redeem|claim|overwrite|replace all|deploy|roll ?back|force push)$',
  'очистить \\p{L}+', 'ответить', 'перевести', 'подписаться', 'комментировать', 'оставить (?:заявк|отзыв|коммент|сообщен)', 'принять', 'принима', 'соглас', 'соглаша', 'зарегистр',
  'бронирова', 'разрешить', 'авторизовать', 'одобрить', 'удалени[ея]', 'продать', 'подписать(?!ся)', '^(?:к )?оплат[ае]$', 'заводск', '^перевод (?:средств|денег)', '^(?:репост|проголосовать|голосовать|позвонить|обменять|пожаловаться|отписка)$', '^вызвать'), 'iu');
// Whole names with such a word that change nothing of value. "Delete" is never one of them.
const HARMLESS = new RegExp(`^(?:${any('(?:clear|remove|reset) (?:all |the )?(?:\\w+ )?(?:filters?|search|zoom|sorting|selection)', '(?:clear (?:all )?|remove )formatting', 'undo(?: .*)?', '(?:purchase|pay|payment|order) (?:history|dates?|stubs?|methods?|status|details)',
  'purchase orders?', 'publish(?:ed|ing)? date', '(?:blog|new|next|previous) posts?', 'read (?:the )?(?:full )?post', 'check ?out (?:our|this) .*', 'hide comments?', 'sort by .*', 'cancel (?:search|reply|comment|edit(?:ing)?|upload|download|selection|changes)', 'submit search', 'merge cells',
  '(?:очистить|сбросить|убрать|снять) (?:все )?(?:фильтры?|поиск|выделение|пол[ея]|форматирование)', 'перевести (?:на \\p{L}+кий|страниц|текст|стать|сообщ|коммент|описан).*')})$`, 'iu');
// A button or a menu entry is risky by any word of its name, a link only by its first one: links are
// titles too ("How to delete a file"). An icon before the word does not count.
const first = name => name.replace(/^[^\p{L}\p{N}"“„«‘']+/u, '').replace(/^permanently /i, '');
// "delete_forever" of an icon font, a soft hyphen in a long word.
const words = name => name.replace(/[\u00ad\u200b]/g, '').replace(/_/g, ' ');
export const risky = c => { const name = words(c.name); return !HARMLESS.test(first(name)) && (/^(button|menuitem|option)$/.test(c.role) ? RISKY.test(name) || RISKY_BUTTON.test(name) : c.role === 'link' && first(name).search(RISKY) === 0); };
