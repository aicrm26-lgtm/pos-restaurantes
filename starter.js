// Carta e inventario de arranque para restaurantes nuevos: así el equipo puede vender desde el primer minuto.
// El administrador los edita o borra en Carta e Inventario.
const CATS = [['entradas', 'Entradas'], ['fuertes', 'Platos fuertes'], ['bebidas', 'Bebidas'], ['postres', 'Postres']];
const ITEMS = [
  ['e1', 'entradas', 'Empanadas (3 und)', 9000, 'Con ají de la casa'],
  ['e2', 'entradas', 'Patacón con hogao', 12000, ''],
  ['f1', 'fuertes', 'Bandeja del día', 26000, 'Arroz, proteína, ensalada y bebida'],
  ['f2', 'fuertes', 'Pechuga a la plancha', 28000, 'Con papas y ensalada'],
  ['f3', 'fuertes', 'Hamburguesa de la casa', 25000, 'Carne 150 g, queso y papas'],
  ['b1', 'bebidas', 'Limonada natural', 7000, ''],
  ['b2', 'bebidas', 'Gaseosa', 5000, ''],
  ['b3', 'bebidas', 'Café', 4000, ''],
  ['p1', 'postres', 'Postre del día', 9000, ''],
];
const INS = [
  ['i1', 'Pollo', 'kg', 18000, 6, 2], ['i2', 'Carne molida', 'kg', 24000, 5, 2], ['i3', 'Arroz', 'kg', 4500, 10, 3],
  ['i4', 'Papa', 'kg', 3000, 12, 4], ['i5', 'Pan hamburguesa', 'und', 900, 30, 10], ['i6', 'Queso', 'kg', 26000, 2, 1],
  ['i7', 'Limón', 'kg', 5000, 4, 1], ['i8', 'Gaseosa', 'und', 2500, 24, 8], ['i9', 'Café', 'kg', 38000, 1, 0.3],
];
const REC = { f2: [['i1', 0.25], ['i4', 0.2]], f3: [['i2', 0.15], ['i5', 1], ['i6', 0.03], ['i4', 0.2]], f1: [['i3', 0.15], ['i1', 0.15]], b1: [['i7', 0.08]], b2: [['i8', 1]], b3: [['i9', 0.012]] };

export function starter() {
  return {
    menu: { cats: CATS.map(([id, name]) => ({ id, name })), items: ITEMS.map(([id, cat, name, price, desc]) => ({ id, cat, name, price, desc, active: true, mods: [] })) },
    inv: { insumos: INS.map(([id, name, unit, cost, stock, min]) => ({ id, name, unit, cost, stock, min })),
      recetas: Object.fromEntries(Object.entries(REC).map(([p, r]) => [p, r.map(([iid, qty]) => ({ iid, qty }))])), movs: [] },
  };
}

