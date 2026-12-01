/**
 * Deterministic nutrient scaling, mirroring the calorie_tracker integration's unit handling so the
 * model never multiplies or adds nutrient values itself.
 */
export const nutrientKeys = [
  'calories',
  'protein',
  'carbohydrates',
  'fat',
  'fiber',
  'sugar',
  'sodium',
] as const;
export type NutrientKey = (typeof nutrientKeys)[number];
export type NutrientValues = Partial<Record<NutrientKey, number>>;

const aliases: Record<string, string> = {
  g: 'g',
  gr: 'g',
  grs: 'g',
  gram: 'g',
  grams: 'g',
  gramo: 'g',
  gramos: 'g',
  ml: 'ml',
  milliliter: 'ml',
  milliliters: 'ml',
  millilitre: 'ml',
  mililitro: 'ml',
  mililitros: 'ml',
  kg: 'kg',
  kilo: 'kg',
  kilos: 'kg',
  kilogram: 'kg',
  kilograms: 'kg',
  kilogramo: 'kg',
  kilogramos: 'kg',
  oz: 'oz',
  ounce: 'oz',
  ounces: 'oz',
  onza: 'oz',
  onzas: 'oz',
  lb: 'lb',
  lbs: 'lb',
  pound: 'lb',
  pounds: 'lb',
  libra: 'lb',
  libras: 'lb',
  l: 'l',
  liter: 'l',
  liters: 'l',
  litre: 'l',
  litres: 'l',
  litro: 'l',
  litros: 'l',
  serving: 'serving',
  servings: 'serving',
  porcion: 'serving',
  porción: 'serving',
  racion: 'serving',
  ración: 'serving',
  unit: 'unit',
  units: 'unit',
  unidad: 'unit',
  unidades: 'unit',
  pieza: 'unit',
  piezas: 'unit',
  piece: 'unit',
  pieces: 'unit',
  cup: 'cup',
  cups: 'cup',
  taza: 'cup',
  tazas: 'cup',
  tbsp: 'tbsp',
  tablespoon: 'tbsp',
  cucharada: 'tbsp',
  cucharadas: 'tbsp',
  tsp: 'tsp',
  teaspoon: 'tsp',
  cucharadita: 'tsp',
  cucharaditas: 'tsp',
};
const families = [
  { g: 1, kg: 1000, oz: 28.3495, lb: 453.592 },
  { ml: 1, l: 1000 },
] as Record<string, number>[];

export function unitKey(unit: string) {
  const text = unit.trim().toLowerCase().replace(/\.$/, '');
  return aliases[text] ?? aliases[text.replace(/s$/, '')] ?? text;
}
/** Size of `quantity` of `from` expressed in `to`, when both measure weight or both volume. */
export function convert(quantity: number, from: string, to: string) {
  const a = unitKey(from),
    b = unitKey(to);
  if (a === b) return quantity;
  const family = families.find((f) => a in f && b in f);
  return family ? (quantity * family[a]) / family[b] : undefined;
}

export interface ServingOption {
  amount: number;
  unit: string;
  /** Base servings this option is worth. */
  multiplier: number;
}
/** How many base servings `quantity unit` (or a count of servings) is. */
export function servingFactor(
  options: ServingOption[],
  portion: { servings?: number; quantity?: number; unit?: string },
) {
  if (portion.quantity === undefined) return portion.servings ?? 1;
  const unit = portion.unit || options[0]?.unit || 'serving';
  for (const option of options)
    if (unitKey(option.unit) === unitKey(unit) && option.amount > 0)
      return (portion.quantity / option.amount) * option.multiplier;
  for (const option of options) {
    const size = convert(portion.quantity, unit, option.unit);
    if (size !== undefined && option.amount > 0) return (size / option.amount) * option.multiplier;
  }
  throw new Error(
    `Unit '${unit}' does not fit this food (${options.map((o) => o.unit).join(', ')}); use servings or a matching unit`,
  );
}

const round = (value: number) => Math.round(value * 100) / 100;
export function scaleNutrients(values: NutrientValues, factor: number): NutrientValues {
  const result: NutrientValues = {};
  for (const key of nutrientKeys)
    if (typeof values[key] === 'number') result[key] = round(values[key]! * factor);
  return result;
}
/** Add several nutrient sets; a nutrient stays only when at least one set reports it. */
export function sumNutrients(sets: NutrientValues[]): NutrientValues {
  const result: NutrientValues = {};
  for (const key of nutrientKeys) {
    const present = sets.filter((s) => typeof s[key] === 'number');
    if (present.length) result[key] = round(present.reduce((sum, s) => sum + s[key]!, 0));
  }
  return result;
}
