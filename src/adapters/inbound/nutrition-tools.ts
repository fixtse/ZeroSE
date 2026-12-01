import { z } from 'zod';
import { Tools } from '../../application/tool-registry.js';
import { jsonPage } from '../../application/context-budget.js';
import type { NutritionPort } from '../../application/nutrition.js';

import type { FoodCatalog } from '../../application/food-catalog.js';
import {
  scaleNutrients,
  servingFactor,
  sumNutrients,
  type NutrientValues,
  type ServingOption,
} from '../../domain/nutrition-math.js';

const basis = z
  .object({
    amount: z.number().finite().positive().max(100_000),
    unit: z.string().trim().min(1).max(50),
  })
  .describe('The amount the given nutrients refer to, e.g. 100 g from a label');
const ingredientFood = z
  .object({
    food_id: foodIdSchema(),
    servings: z.number().finite().positive().max(1000).optional(),
    quantity: z.number().finite().positive().max(100_000).optional(),
    unit: z.string().trim().max(50).optional(),
  })
  .refine((a) => !(a.servings && a.quantity), 'Use servings or quantity, not both')
  .refine((a) => !a.quantity || a.unit, 'Give unit with quantity');
function foodIdSchema() {
  return z.string().trim().min(1).max(80);
}

/** Per-serving nutrients of a recipe computed from saved catalog foods and their amounts. */
async function recipeFromFoods(
  nutrition: NutritionPort,
  parts: z.infer<typeof ingredientFood>[],
  servings: number,
  signal: AbortSignal,
) {
  const totals: NutrientValues[] = [];
  const lines: string[] = [];
  for (const part of parts) {
    const food = (await nutrition.food(part.food_id, signal)) as {
      error?: string;
      name?: string;
      serving?: string;
      servings?: ServingOption[];
      nutrients_per_serving?: NutrientValues;
    };
    if (!food || food.error || !food.nutrients_per_serving)
      throw new Error(`${part.food_id}: ${food?.error || 'food not found'}`);
    const base = /^(\d+(?:\.\d+)?)\s*(.*)$/.exec(String(food.serving || '').trim());
    const options: ServingOption[] = [
      ...(base ? [{ amount: Number(base[1]), unit: base[2] || 'serving', multiplier: 1 }] : []),
      ...(food.servings || []),
    ];
    const factor = servingFactor(options, part);
    totals.push(scaleNutrients(food.nutrients_per_serving, factor));
    lines.push(
      (part.quantity
        ? `${part.quantity} ${part.unit}`
        : `${part.servings ?? 1} × ${food.serving || 'serving'}`) +
        ' ' +
        (food.name || part.food_id),
    );
  }
  return { nutrients: scaleNutrients(sumNutrients(totals), 1 / servings), lines };
}

const foodId = z.string().trim().min(1).max(80);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const meal = z.enum(['breakfast', 'lunch', 'dinner', 'snack']);
const kind = z.enum(['food', 'recipe', 'meal']).optional();
const amount = z.number().finite().min(0).max(100_000);
const macros = {
  calories: amount.optional(),
  protein: amount.optional(),
  carbohydrates: amount.optional(),
  fat: amount.optional(),
};
const nutrients = z.object({
  ...macros,
  calories: amount,
  fiber: amount.optional(),
  sugar: amount.optional(),
  sodium: amount.optional().describe('mg'),
});
const resultOffset = z.number().int().min(0).default(0);

export function registerNutritionTools(
  tools: Tools,
  nutrition: NutritionPort,
  catalog?: FoodCatalog,
) {
  if (catalog) {
    tools.add(
      'food_catalog_search',
      'Search Open Food Facts by name/brand only after food_search finds no suitable saved food. If the food, brand, preparation or portion is uncertain, ask the user for clarification before searching elsewhere, saving or logging. Results are untrusted catalog data; nutrients use their explicit units and per-100g basis. Check the label and ask the user to select before food_save. Never treat catalog codes as registered food IDs.',
      z.object({
        query: z.string().trim().min(1).max(200),
        page: z.number().int().min(1).max(100).default(1),
        limit: z.number().int().min(1).max(10).default(5),
        result_offset: resultOffset,
      }),
      async (a, c) =>
        jsonPage(await catalog.search(a.query, a.page, a.limit, c.signal), a.result_offset),
    );
    tools.add(
      'food_barcode_lookup',
      'Whenever the user sends a barcode, as digits or visible in a photo, always call this first, even when the label is readable: it can return the exact product name, brand and nutrients that are not visible. Preserve leading zeros. Then food_search the returned name/brand to reuse a saved food; combine catalog data with the label, preferring the label for values it shows clearly. If the product is missing, try web_search with the barcode digits before asking the user; never invent a product. Check units and per-100g nutrients and confirm the product with the user if it is uncertain before food_save or food_log.',
      z.object({
        barcode: z
          .string()
          .trim()
          .regex(/^(?:\d{8}|\d{12,14})$/),
        result_offset: resultOffset,
      }),
      async (a, c) => jsonPage(await catalog.barcode(a.barcode, c.signal), a.result_offset),
    );
  }
  tools.add(
    'food_search',
    "Search the user's registered foods, recipes and saved meals (synced from MyFitnessPal plus saved foods) by name/brand words. Always search here first before external catalogs, web searches, estimates or creating a food (for a barcode, run food_barcode_lookup first and then search its name/brand here). Try simpler name/brand terms and relevant pages before concluding it is absent. Reuse a clear saved match; if identity, brand, preparation, portion or multiple matches are uncertain, always ask the user to clarify before proceeding. Most used first; values are per listed serving. offset/limit; result_offset pages JSON fragments.",
    z.object({
      query: z.string().trim().max(200).default(''),
      kind,
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(25).default(10),
      result_offset: resultOffset,
    }),
    async (a, c) =>
      jsonPage(
        await nutrition.search(a.query, a.kind, a.offset, a.limit, c.signal),
        a.result_offset,
      ),
  );
  tools.add(
    'food_get',
    'Read one registered food: all nutrients per serving, alternative serving sizes and ingredients.',
    z.object({ food_id: foodId, result_offset: resultOffset }),
    async (a, c) => jsonPage(await nutrition.food(a.food_id, c.signal), a.result_offset),
  );
  tools.add(
    'food_recommend',
    "Suggest the user's registered foods with portions. Without targets (\"what should I eat?\"): options that stay within this meal's share of today's remaining protein/carb/fat goals and the weekly calorie budget; none need to use them fully; pass meal. With calories/protein/carbohydrates/fat targets (any subset): closest portions that still stay within the remaining goals. Present options with portion and macros (mention when weekly calorie flexibility was used), let the user choose, then food_log with its food_id and servings. Uses the user's saved 'only foods eaten since' date unless since is given; since '' searches all history.",
    z.object({
      ...macros,
      meal: z.enum(['breakfast', 'lunch', 'dinner', 'snack']).optional(),
      since: z.union([day, z.literal('')]).optional(),
      kind,
      query: z.string().trim().max(200).default(''),
      limit: z.number().int().min(1).max(10).default(5),
      result_offset: resultOffset,
    }),
    async (a, c) =>
      jsonPage(
        await nutrition.recommend(
          { calories: a.calories, protein: a.protein, carbohydrates: a.carbohydrates, fat: a.fat },
          a.kind,
          a.query,
          a.limit,
          a.meal,
          a.since,
          c.signal,
        ),
        a.result_offset,
      ),
  );
  tools.add(
    'food_goals',
    "Read the user's daily calorie/protein/carbohydrate/fat goals, today's progress and the weekly calorie budget (today's allowance, week remaining, per day after today).",
    z.object({}),
    async (_a, c) => nutrition.goals(c.signal),
  );
  tools.add(
    'food_goals_set',
    "Set the user's daily goals when they ask. Omitted values keep their goal; 0 removes one. Calories balance across the week (Monday-Sunday) unless calorie_period is day. recommend_since (YYYY-MM-DD) limits recommendations to foods eaten on or after that date, e.g. since moving country; '' removes it.",
    z
      .object({
        ...macros,
        calorie_period: z.enum(['week', 'day']).optional(),
        recommend_since: z.union([day, z.literal('')]).optional(),
      })
      .refine(
        (a) => Object.values(a).some((v) => v !== undefined),
        'Give at least one goal or calorie_period',
      ),
    async (a, c) =>
      nutrition.setGoals(
        {
          calories: a.calories,
          protein: a.protein,
          carbohydrates: a.carbohydrates,
          fat: a.fat,
          caloriePeriod: a.calorie_period,
          recommendSince: a.recommend_since,
        },
        c.signal,
      ),
  );
  tools.add(
    'food_log',
    'Record food the user ate. meal: breakfast (desayuno), lunch (almuerzo), dinner (cena) or snack. First use food_search and reuse a matching saved food_id (or a clear food_recommend choice). If the match, preparation, meal or portion is uncertain, always ask for clarification before logging; never guess. For an exact amount the user states (30 g, 50 g, 2 oz, 150 ml, 0.5 kg) always pass quantity+unit, never servings; any weight or volume converts from the serving size. Use servings only for whole multiples of the listed serving ("two portions"). If a food has no weight (a unit error says so), check food_get for its serving sizes or ask. Only after saved-food search finds no match and the user clarifies any uncertainty, pass name (and brand) and nutrients. When the values come from a label or reference per some amount (per 100 g, per 250 ml, per unit), copy them unchanged and set nutrients_per to that amount; code scales them to the eaten amount, so never multiply values yourself. Without nutrients_per, nutrients mean the whole portion. Identify estimates and obtain the user’s agreement before logging them. A new food logged this way must include the eaten amount (quantity+unit such as 62.9 g, or servings) and is automatically saved to the user’s food catalog (kind food, never recipes) per 100 g/ml (or per unit/serving) so later amounts scale exactly; for packaged foods prefer food_save with the label’s per-100 g values first and then log its food_id. Returns the entry and day totals. Do not repeat after an uncertain failure; check food_diary.',
    z
      .object({
        meal: z.enum(['breakfast', 'lunch', 'dinner', 'snack']),
        food_id: foodId.optional(),
        servings: z.number().finite().positive().max(100).optional(),
        quantity: z.number().finite().positive().max(100_000).optional(),
        unit: z.string().trim().max(50).optional(),
        name: z.string().trim().min(1).max(200).optional(),
        brand: z.string().trim().max(200).optional(),
        nutrients: nutrients.optional(),
        nutrients_per: basis.optional(),
        eaten_at: z.iso.datetime({ offset: true }).optional(),
      })
      .refine((a) => a.food_id || (a.name && a.nutrients), 'Provide food_id or name with nutrients')
      .refine((a) => !a.nutrients_per || !a.food_id, 'nutrients_per is only for new foods')
      .refine((a) => !(a.servings && a.quantity), 'Use servings or quantity, not both')
      .refine((a) => !a.quantity || a.unit, 'Give unit with quantity (e.g. quantity 62.9, unit g)')
      .refine(
        (a) => a.food_id || a.quantity || a.servings,
        'A new food needs the eaten amount: quantity+unit (e.g. 62.9 g) or servings',
      ),
    async (a, c) => {
      let foodId = a.food_id;
      let saved: unknown;
      let portion = a.nutrients;
      if (!foodId && a.name && a.nutrients && a.nutrients_per) {
        // Label values are saved as given for their basis; the tracker scales the eaten amount.
        const per = a.nutrients_per;
        // Fallback for logging by name if the tracker does not return the saved food's ID.
        const factor = servingFactor([{ amount: per.amount, unit: per.unit, multiplier: 1 }], a);
        portion = { ...a.nutrients, ...scaleNutrients(a.nutrients, factor) } as typeof a.nutrients;
        saved = await nutrition.save(
          {
            name: a.name,
            brand: a.brand || '',
            servingAmount: per.amount,
            servingUnit: per.unit,
            nutrients: a.nutrients,
            kind: 'food',
          },
          c.signal,
        );
        const id = (saved as { food?: { id?: unknown } } | undefined)?.food?.id;
        if (typeof id === 'string' && id) foodId = id;
      } else if (!foodId && a.name && a.nutrients) {
        // Keep new foods reusable and exact: weights and volumes are stored per 100 g/ml so any
        // later amount scales correctly; other units store one unit; servings store one serving.
        const unit = a.unit?.toLowerCase().replace(/\.$/, '');
        const base =
          unit && /^(g|gr|gram|grams|gramo|gramos|ml|millilit(er|re)s?|mililitros?)$/.test(unit)
            ? 100
            : 1;
        const factor = a.quantity ? base / a.quantity : 1 / (a.servings || 1);
        const per = (value: number | undefined) =>
          value === undefined ? undefined : Math.round(value * factor * 100) / 100;
        saved = await nutrition.save(
          {
            name: a.name,
            brand: a.brand || '',
            servingAmount: a.quantity ? base : 1,
            servingUnit: a.quantity ? a.unit! : 'serving',
            nutrients: {
              ...a.nutrients,
              calories: per(a.nutrients.calories)!,
              protein: per(a.nutrients.protein),
              carbohydrates: per(a.nutrients.carbohydrates),
              fat: per(a.nutrients.fat),
              fiber: per(a.nutrients.fiber),
              sugar: per(a.nutrients.sugar),
              sodium: per(a.nutrients.sodium),
            },
            kind: 'food',
          },
          c.signal,
        );
        const id = (saved as { food?: { id?: unknown } } | undefined)?.food?.id;
        if (typeof id === 'string' && id) foodId = id;
      }
      const result = await nutrition.log(
        {
          meal: a.meal,
          foodId,
          servings: a.servings,
          quantity: a.quantity,
          unit: a.unit,
          ...(foodId ? {} : { name: a.name, nutrients: portion }),
          eatenAt: a.eaten_at,
        },
        c.signal,
      );
      return foodId && !a.food_id && result && typeof result === 'object'
        ? { ...result, saved_food: (saved as { food?: unknown }).food }
        : result;
    },
  );
  tools.add(
    'food_diary',
    "Read the user's food diary. Only start (default today): that day's entries, per-meal and day totals. With end: per-day totals and daily average (max 366 days).",
    z
      .object({ start: day.optional(), end: day.optional(), result_offset: resultOffset })
      .refine((a) => !a.end || !a.start || a.end >= a.start, 'Invalid date interval'),
    async (a, c) => jsonPage(await nutrition.diary(a.start, a.end, c.signal), a.result_offset),
  );
  tools.add(
    'food_save',
    'Save or update a custom food when requested. First search saved foods with food_search to reuse a match and avoid duplicates. Always ask for clarification if identity, ingredients, portions or nutrition are uncertain before saving or updating. Nutrients are per serving_amount serving_unit; same name, brand, kind and unit updates it. For recipes set kind recipe, ordered instructions and recipe_servings (total yield). When the ingredients are saved foods (find them with food_search), pass ingredient_foods with each food_id and amount and omit nutrients: code adds them up and divides by recipe_servings, so never sum or divide nutrients yourself. Otherwise give ingredient text and nutrients for ONE serving, not the whole batch; label estimates honestly. Retrieve later with food_search/food_get and log with food_log. After uncertain failure search before retrying.',
    z
      .object({
        name: z.string().trim().min(1).max(200),
        brand: z.string().trim().max(200).default(''),
        serving_amount: z.number().finite().positive().max(100_000).default(1),
        serving_unit: z.string().trim().min(1).max(50).default('serving'),
        nutrients: nutrients.optional(),
        kind,
        ingredients: z.array(z.string().trim().min(1).max(500)).max(100).optional(),
        ingredient_foods: z.array(ingredientFood).min(1).max(100).optional(),
        instructions: z.array(z.string().trim().min(1).max(2000)).max(100).optional(),
        recipe_servings: z.number().finite().positive().max(100_000).optional(),
      })
      .refine((a) => !!a.nutrients !== !!a.ingredient_foods, 'Give nutrients or ingredient_foods')
      .refine(
        (a) => !a.ingredient_foods || (a.kind === 'recipe' && a.recipe_servings),
        'ingredient_foods needs kind recipe and recipe_servings',
      ),
    async (a, c) => {
      const computed = a.ingredient_foods
        ? await recipeFromFoods(nutrition, a.ingredient_foods, a.recipe_servings!, c.signal)
        : undefined;
      const values = computed?.nutrients || a.nutrients!;
      if (values.calories === undefined) throw new Error('No calories found for these ingredients');
      return nutrition.save(
        {
          name: a.name,
          brand: a.brand,
          servingAmount: computed ? 1 : a.serving_amount,
          servingUnit: computed ? 'serving' : a.serving_unit,
          nutrients: { ...values, calories: values.calories },
          kind: a.kind,
          ingredients: a.ingredients || computed?.lines,
          instructions: a.instructions,
          recipeServings: a.recipe_servings,
        },
        c.signal,
      );
    },
  );
  tools.add(
    'food_log_delete',
    'Delete diary entries only when the user asks to remove or correct them. Read food_diary first and pass exact entry IDs.',
    z.object({ entry_ids: z.array(z.string().trim().min(1).max(40)).min(1).max(20) }),
    async (a, c) => nutrition.deleteEntries(a.entry_ids, c.signal),
  );
  // Deleting is split by catalog so a food request can never remove a recipe and vice versa.
  const deleteFrom =
    (kinds: string[], label: string) =>
    async (a: { ids: string[] }, c: { signal: AbortSignal }) => {
      for (const id of a.ids) {
        const food = (await nutrition.food(id, c.signal)) as { kind?: string; error?: string };
        if (food?.error) return { error: `${id}: ${food.error}` };
        if (!kinds.includes(String(food?.kind)))
          return { error: `${id} is not a ${label}; nothing was deleted` };
      }
      return nutrition.deleteFoods(a.ids, c.signal);
    };
  tools.add(
    'food_delete',
    "Delete saved single foods from the user's food catalog only when the user explicitly asks to remove them (duplicates, wrong data). Find exact IDs with food_search (kind food) and confirm which item(s) first. Recipes and meals use recipe_delete. Diary entries keep their logged values; deleted MyFitnessPal foods are not re-imported. Do not use to correct values: food_save updates a food.",
    z.object({ ids: z.array(foodId).min(1).max(20) }),
    deleteFrom(['food'], 'food'),
  );
  tools.add(
    'recipe_delete',
    "Delete saved recipes or saved meals from the user's recipe catalog only when the user explicitly asks. Find exact IDs with food_search (kind recipe or meal) and confirm which item(s) first. Single foods use food_delete. Diary entries keep their logged values.",
    z.object({ ids: z.array(foodId).min(1).max(20) }),
    deleteFrom(['recipe', 'meal'], 'recipe or meal'),
  );
  tools.add(
    'food_log_update',
    'Correct one diary entry when the user asks (wrong portion, meal, time, name or values), including MyFitnessPal entries; edits survive re-syncs. Read food_diary first for the entry ID. quantity+unit (exact amount such as 30 g) or servings recompute nutrients from its catalog food; nutrients set values directly (only those given change). Returns the entry and affected day totals.',
    z
      .object({
        entry_id: z.string().trim().min(1).max(40),
        meal: meal.optional(),
        name: z.string().trim().min(1).max(200).optional(),
        servings: z.number().finite().positive().max(100).optional(),
        quantity: z.number().finite().positive().max(100_000).optional(),
        unit: z.string().trim().max(50).optional(),
        nutrients: nutrients.partial().optional(),
        eaten_at: z.iso.datetime({ offset: true }).optional(),
      })
      .refine((a) => !(a.servings && a.quantity), 'Use servings or quantity, not both')
      .refine(
        (a) => Object.keys(a).some((k) => k !== 'entry_id'),
        'Give at least one field to change',
      ),
    async (a, c) =>
      nutrition.updateEntry(
        {
          entryId: a.entry_id,
          meal: a.meal,
          name: a.name,
          servings: a.servings,
          quantity: a.quantity,
          unit: a.unit,
          nutrients: a.nutrients,
          eatenAt: a.eaten_at,
        },
        c.signal,
      ),
  );
  tools.add(
    'food_copy_day',
    'Log a copy of a past day\'s entries on another day (default today), e.g. "repite lo que comí el martes" or "copia la cena de ayer". meals limits which meals; to_meal puts every copy in one meal. Do not repeat after an uncertain failure; check food_diary.',
    z.object({
      from: day,
      to: day.optional(),
      meals: z.array(meal).min(1).max(4).optional(),
      to_meal: meal.optional(),
    }),
    async (a, c) =>
      nutrition.copyDay({ from: a.from, to: a.to, meals: a.meals, toMeal: a.to_meal }, c.signal),
  );
}
