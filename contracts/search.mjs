/**
 * Normaliza texto para busca humana e determinística.
 *
 * NFD + remoção de marcas faz "ação" casar com "acao". Pontuação vira
 * separador, em vez de ser removida ("Half-Life" também casa com "half life"),
 * e espaços repetidos não alteram o resultado.
 */
export function normalizeSearchText(value) {
  return String(value == null ? "" : value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{Letter}\p{Number}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ")
}

