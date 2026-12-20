// =====================================================================
// backgrounds.js — the Nikunj backgrounds a sadhak can choose from.
//
// To add one: put the picture in img/bg/<id>.webp and a small copy in
// img/thumb/<id>.webp, then add a line here. Each picture colours the
// page around it:
//   top:    colour of the top bar and the top of the header
//   band:   colour the header fades into (r,g,b)
//   accent: gold-like colour for percentages, rings and small labels
//   haze:   tint of the glass cards (r,g,b)
//   dim:    how much the picture is darkened under the cards, at the
//           top and at the bottom (bright pictures get more)
//   mode:   'dark'  → photo, white text
//           'light' → the Simple theme: drawn scene on a cream page, dark text
// =====================================================================
window.BACKGROUNDS = [
  { id: 'simple', name: 'Simple', mode: 'light', top: '#f4ede0', band: '236,228,210', accent: '#2f6b4f', haze: '255,253,248', dim: [0, 0], file: 'simple.svg' },
  { id: 'flute-meadow', name: 'Flute by the river', mode: 'dark', top: '#12140a', band: '46,50,22', accent: '#ecd98a', haze: '190,190,120', dim: [0.42, 0.66] },
  { id: 'butterfly-path', name: 'Butterfly path', mode: 'dark', top: '#0b140d', band: '32,52,30', accent: '#dfe7a8', haze: '140,180,110', dim: [0.25, 0.58] },
  { id: 'sunlit-valley', name: 'Sunlit valley', mode: 'dark', top: '#061a17', band: '18,58,50', accent: '#e7e1a6', haze: '110,180,160', dim: [0.25, 0.55] },
  { id: 'mossy-glade', name: 'Mossy glade', mode: 'dark', top: '#0b1208', band: '36,48,24', accent: '#e6d48e', haze: '150,170,100', dim: [0.2, 0.55] },
  { id: 'lotus-pond', name: 'Lotus pond', mode: 'dark', top: '#07140d', band: '24,56,40', accent: '#e6d39a', haze: '110,170,130', dim: [0.12, 0.5] },
  { id: 'meadow-play', name: 'Play in the meadow', mode: 'dark', top: '#15120a', band: '60,50,28', accent: '#f0d58e', haze: '190,170,120', dim: [0.42, 0.66] },
  { id: 'flute-tree', name: 'Flute under the tree', mode: 'dark', top: '#0d1410', band: '40,56,40', accent: '#e3e9b8', haze: '150,180,140', dim: [0.38, 0.64] },
  { id: 'dusk-hill', name: 'Kanha on the hill', mode: 'dark', top: '#0d1020', band: '38,44,78', accent: '#e9c77b', haze: '120,135,200', dim: [0.12, 0.5] },
  { id: 'boat-lights', name: 'Boat of lights', mode: 'dark', top: '#070d22', band: '19,35,77', accent: '#cfe0ff', haze: '120,160,230', dim: [0.28, 0.58] },
  { id: 'swing-light', name: 'The swing', mode: 'dark', top: '#141310', band: '54,50,40', accent: '#ecc98c', haze: '190,170,130', dim: [0.32, 0.6] },
  { id: 'forest-glow', name: 'Glowing forest walk', mode: 'dark', top: '#06110d', band: '20,44,36', accent: '#d9e7b0', haze: '110,160,130', dim: [0.2, 0.58] }
];
