// Проверяем только текст изделия. Идентификаторы, реквизиты, ссылки и имена файлов не являются описанием.
const forbidden = /(?:^|[^\p{L}\p{N}_])каркас(?:а|у|ом|е|ы|ов|ам|ами|ах)?(?=$|[^\p{L}\p{N}_])/iu;
const fields = ['name', 'kind', 'title', 'description', 'note', 'size'];
const legacy = ['title', 'outer', 'inner', 'hinges', 'drawers', 'lighting', 'note', 'description'];
const list = value => Array.isArray(value) ? value : [];
const index = rows => new Map(list(rows).filter(row => typeof row?.id === 'string').map(row => [row.id, row]));

function changedText(row, before, keys) {
  return keys.find(key => typeof row?.[key] === 'string' && row[key] !== before?.[key] && forbidden.test(row[key]));
}

/** Существующие позиции и разделы сопоставляются по ID даже после перестановки. */
export function terminologyError(state, saved) {
  const priorItems = index(saved?.items);
  for (const [i, item] of list(state?.items).entries()) {
    const before = priorItems.get(item?.id);
    const message = path => 'Позиция ' + (i + 1) + '. В поле items[' + i + '].' + path +
      ' обнаружено слово «Каркас». Используйте термин «Корпус».';
    const key = changedText(item, before, fields);
    if (key) return message(key);
    for (const group of ['specifications', 'products']) {
      const prior = list(before?.[group]);
      const byId = index(prior);
      for (const [j, row] of list(item?.[group]).entries()) {
        const original = row?.id ? byId.get(row.id) : group === 'products' ? prior[j] : undefined;
        const field = changedText(row, original, group === 'products' ? legacy : ['label', 'value']);
        if (field) return message(group + '[' + j + '].' + field);
      }
    }
  }
  return null;
}
