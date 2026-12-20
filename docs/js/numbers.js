// =====================================================================
// numbers.js — Indian number formatting and numbers in words.
//   formatIN(100000)  → "1,00,000"
//   wordsIN(250000)   → "two lakh fifty thousand"
// =====================================================================
(function () {
  const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
    'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen',
    'eighteen', 'nineteen'];
  const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

  function below100(n) {
    if (n < 20) return ONES[n];
    const t = Math.floor(n / 10), o = n % 10;
    return TENS[t] + (o ? '-' + ONES[o] : '');
  }

  function below1000(n) {
    const h = Math.floor(n / 100), r = n % 100;
    const parts = [];
    if (h) parts.push(ONES[h] + ' hundred');
    if (r) parts.push(below100(r));
    return parts.join(' ');
  }

  // Indian grouping: crore (1,00,00,000), lakh (1,00,000), thousand, hundred.
  function wordsIN(n) {
    n = Math.floor(Number(n));
    if (!Number.isFinite(n) || n < 0) return '';
    if (n === 0) return 'zero';
    const parts = [];
    const crore = Math.floor(n / 10000000);
    const lakh = Math.floor((n % 10000000) / 100000);
    const thousand = Math.floor((n % 100000) / 1000);
    const rest = n % 1000;
    if (crore) parts.push(wordsIN(crore) + ' crore');
    if (lakh) parts.push(below100(lakh) + ' lakh');
    if (thousand) parts.push(below100(thousand) + ' thousand');
    if (rest) parts.push(below1000(rest));
    return parts.join(' ');
  }

  function formatIN(n) {
    if (n === null || n === undefined || n === '') return '';
    return new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 }).format(Number(n));
  }

  // Digits only, from whatever was typed or pasted ("1,00,000" → "100000").
  function digitsOnly(text) {
    return String(text || '').replace(/[^0-9]/g, '').replace(/^0+(?=\d)/, '');
  }

  window.NUM = { wordsIN, formatIN, digitsOnly };
})();
