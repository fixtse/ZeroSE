import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Tools } from '../src/application/tool-registry.js';
import { registerNutritionTools } from '../src/adapters/inbound/nutrition-tools.js';
import { HomeAssistantNutrition } from '../src/adapters/outbound/home-assistant-nutrition.js';
import { toolCapability } from '../src/domain/access.js';

test('nutrition tools call the Home Assistant calorie_tracker services', async () => {
  const calls: [string, Record<string, unknown>][] = [];
  const ha = {
    async serviceResponse(service: string, data: Record<string, unknown>) {
      calls.push([service, data]);
      return { ok: service };
    },
    async callService() {},
  };
  const tools = new Tools({ audit: async () => {} } as any);
  registerNutritionTools(tools, new HomeAssistantNutrition(ha as any));
  const ctx = { session: 's', jobId: 'j', signal: new AbortController().signal };
  const call = (name: string, args: unknown) => tools.call(name, args, ctx);

  await call('food_recommend', { calories: 500, protein: 35 });
  assert.deepEqual(calls.at(-1), [
    'calorie_tracker.recommend_foods',
    { calories: 500, protein: 35, limit: 5 },
  ]);
  await call('food_log', { meal: 'dinner', food_id: 'mfp:1', quantity: 250, unit: 'g' });
  assert.deepEqual(calls.at(-1), [
    'calorie_tracker.log_food',
    { meal: 'dinner', food_id: 'mfp:1', quantity: 250, unit: 'g' },
  ]);
  await assert.rejects(
    call('food_log', { meal: 'snack', name: 'Coffee', nutrients: { calories: 60 } }),
  );
  await call('food_log', {
    meal: 'snack',
    name: 'Coffee',
    servings: 1,
    nutrients: { calories: 60 },
  });
  assert.deepEqual(calls.at(-2), [
    'calorie_tracker.save_food',
    { name: 'Coffee', serving_amount: 1, serving_unit: 'serving', calories: 60, kind: 'food' },
  ]);
  // Without a saved food ID in the response, the entry is still logged by name.
  assert.deepEqual(calls.at(-1)?.[1], { meal: 'snack', servings: 1, name: 'Coffee', calories: 60 });
  await call('food_save', {
    name: 'Soup',
    kind: 'recipe',
    ingredients: ['400 g beans'],
    instructions: ['Simmer.'],
    recipe_servings: 4,
    nutrients: { calories: 200 },
  });
  assert.deepEqual(calls.at(-1), [
    'calorie_tracker.save_food',
    {
      name: 'Soup',
      serving_amount: 1,
      serving_unit: 'serving',
      calories: 200,
      kind: 'recipe',
      ingredients: ['400 g beans'],
      instructions: ['Simmer.'],
      recipe_servings: 4,
    },
  ]);
  await assert.rejects(
    call('food_save', { name: 'Soup', nutrients: { calories: 200 }, recipe_servings: 0 }),
  );
  await call('food_diary', {});
  assert.deepEqual(calls.at(-1), ['calorie_tracker.get_diary', {}]);

  await call('food_recommend', { meal: 'dinner' });
  assert.deepEqual(calls.at(-1), ['calorie_tracker.recommend_foods', { limit: 5, meal: 'dinner' }]);
  await call('food_goals_set', { protein: 140, fat: 60, calorie_period: 'week' });
  assert.deepEqual(calls.at(-1), [
    'calorie_tracker.set_goals',
    { protein: 140, fat: 60, calorie_period: 'week' },
  ]);
  await call('food_goals_set', { recommend_since: '2025-03-01' });
  assert.deepEqual(calls.at(-1), ['calorie_tracker.set_goals', { recommend_since: '2025-03-01' }]);
  await call('food_goals_set', { recommend_since: '' });
  assert.deepEqual(calls.at(-1), ['calorie_tracker.set_goals', { recommend_since: '' }]);
  await call('food_recommend', { meal: 'lunch', since: '' });
  assert.deepEqual(calls.at(-1), [
    'calorie_tracker.recommend_foods',
    { limit: 5, meal: 'lunch', since: '' },
  ]);
  await assert.rejects(call('food_goals_set', {}), /at least one goal/);
  await assert.rejects(call('food_log', { meal: 'lunch' }), /food_id or name/);
  await assert.rejects(
    call('food_log', { meal: 'lunch', food_id: 'x', servings: 1, quantity: 2 }),
    /not both/,
  );
  await call('food_log_update', { entry_id: 'mfp:9', meal: 'lunch', nutrients: { protein: 30 } });
  assert.deepEqual(calls.at(-1), [
    'calorie_tracker.update_entry',
    { entry_id: 'mfp:9', meal: 'lunch', protein: 30 },
  ]);
  await assert.rejects(call('food_log_update', { entry_id: 'x' }), /at least one field/);
  await call('food_copy_day', { from: '2026-11-13', meals: ['dinner'] });
  assert.deepEqual(calls.at(-1), [
    'calorie_tracker.copy_day',
    { from: '2026-11-13', meals: ['dinner'] },
  ]);
  assert.equal(toolCapability('food_log'), 'nutrition');
  assert.equal(toolCapability('food_copy_day'), 'nutrition');
  assert.equal(toolCapability('recipe_delete'), 'nutrition');
});

test('every nutrition operation uses the profile-bound user, including direct service paths', async () => {
  const calls: [string, Record<string, unknown>][] = [];
  const ha = {
    async serviceResponse(service: string, data: Record<string, unknown>) {
      calls.push([service, data]);
      return { ok: true };
    },
    async callService() {},
  };
  const nutrition = new HomeAssistantNutrition(ha, 'alice');
  await nutrition.search('', undefined, 0, 10);
  await nutrition.food('shared-food-id');
  await nutrition.recommend({}, undefined, '', 5, 'lunch', '');
  await nutrition.goals();
  await nutrition.setGoals({ protein: 100, recommendSince: '' });
  await nutrition.log({ meal: 'lunch', foodId: 'shared-food-id' });
  await nutrition.diary(undefined, undefined);
  await nutrition.save({
    name: 'Soup',
    brand: '',
    servingAmount: 1,
    servingUnit: 'serving',
    nutrients: { calories: 200 },
  });
  await nutrition.deleteEntries(['entry']);
  await nutrition.updateEntry({ entryId: 'entry', servings: 2 });
  await nutrition.copyDay({ from: '2026-11-18' });
  assert.equal(calls.length, 11);
  for (const [, data] of calls) assert.equal(data.user_id, 'alice');
  assert.equal(calls[2][1].since, '');
  assert.equal(calls[4][1].recommend_since, '');
  await new HomeAssistantNutrition(ha, 'bob').goals();
  assert.equal(calls.at(-1)?.[1].user_id, 'bob');
});

test('tracker user discovery is bounded and skips absent services', async () => {
  const query = { search: 'Alice', offset: 20, limit: 5 };
  let available = false;
  const ha = {
    async serviceCatalog() {
      return {
        items: available ? [{ id: 'calorie_tracker.list_users', name: 'Users' }] : [],
        total: available ? 1 : 0,
      };
    },
    async serviceResponse(service: string, data: Record<string, unknown>) {
      assert.equal(service, 'calorie_tracker.list_users');
      assert.deepEqual(data, query);
      return { items: [{ id: 'alice', name: 'Alice' }], total: 26 };
    },
  };
  const signal = new AbortController().signal;
  assert.deepEqual(await HomeAssistantNutrition.users(ha, query, signal), {
    available: false,
    items: [],
    total: 0,
  });
  available = true;
  assert.deepEqual(await HomeAssistantNutrition.users(ha, query, signal), {
    available: true,
    items: [{ id: 'alice', name: 'Alice' }],
    total: 26,
  });
});

test('logging a new food stores it in the food catalog and logs the saved food', async () => {
  const calls: [string, Record<string, unknown>][] = [];
  const ha = {
    async serviceResponse(service: string, data: Record<string, unknown>) {
      calls.push([service, data]);
      if (service === 'calorie_tracker.save_food')
        return { food: { id: 'custom:pavo', kind: 'food', name: 'Pavo' } };
      return { entry: { id: 'e1' } };
    },
    async callService() {},
  };
  const tools = new Tools({ audit: async () => {} } as any);
  registerNutritionTools(tools, new HomeAssistantNutrition(ha as any));
  const ctx = { session: 's', jobId: 'j', signal: new AbortController().signal };
  const result = await tools.call(
    'food_log',
    {
      meal: 'breakfast',
      name: 'Pavo',
      brand: 'Hacendado',
      quantity: 62.9,
      unit: 'g',
      nutrients: { calories: 56, protein: 12.9 },
    },
    ctx,
  );
  assert.deepEqual(calls, [
    [
      'calorie_tracker.save_food',
      {
        name: 'Pavo',
        brand: 'Hacendado',
        serving_amount: 100,
        serving_unit: 'g',
        calories: 89.03,
        protein: 20.51,
        kind: 'food',
      },
    ],
    [
      'calorie_tracker.log_food',
      { meal: 'breakfast', food_id: 'custom:pavo', quantity: 62.9, unit: 'g' },
    ],
  ]);
  assert.equal((result as any).saved_food.id, 'custom:pavo');
});

test('food_delete and recipe_delete only remove items from their own catalog', async () => {
  const calls: [string, Record<string, unknown>][] = [];
  const kinds: Record<string, string> = { 'manual:pavo-g': 'food', 'mfp-recipe:1': 'recipe' };
  const ha = {
    async serviceResponse(service: string, data: Record<string, unknown>) {
      calls.push([service, data]);
      if (service === 'calorie_tracker.get_food')
        return { id: data.food_id, kind: kinds[String(data.food_id)] };
      return { deleted: 1 };
    },
    async callService() {},
  };
  const tools = new Tools({ audit: async () => {} } as any);
  registerNutritionTools(tools, new HomeAssistantNutrition(ha as any));
  const ctx = { session: 's', jobId: 'j', signal: new AbortController().signal };
  assert.match(
    String(((await tools.call('food_delete', { ids: ['mfp-recipe:1'] }, ctx)) as any).error),
    /not a food/,
  );
  assert.match(
    String(((await tools.call('recipe_delete', { ids: ['manual:pavo-g'] }, ctx)) as any).error),
    /not a recipe/,
  );
  assert.ok(!calls.some(([service]) => service === 'calorie_tracker.delete_foods'));
  await tools.call('food_delete', { ids: ['manual:pavo-g'] }, ctx);
  assert.deepEqual(calls.at(-1), ['calorie_tracker.delete_foods', { food_ids: ['manual:pavo-g'] }]);
  await tools.call('recipe_delete', { ids: ['mfp-recipe:1'] }, ctx);
  assert.deepEqual(calls.at(-1), ['calorie_tracker.delete_foods', { food_ids: ['mfp-recipe:1'] }]);
});

test('label values and recipes are scaled by code, not by the model', async () => {
  const calls: [string, Record<string, unknown>][] = [];
  const foods: Record<string, unknown> = {
    rice: {
      id: 'rice',
      name: 'Arroz',
      serving: '100 g',
      servings: [{ amount: 1, unit: 'cup', multiplier: 1.85 }],
      nutrients_per_serving: { calories: 130, protein: 2.7, carbohydrates: 28 },
    },
    egg: {
      id: 'egg',
      name: 'Huevo',
      serving: '1 unit',
      servings: [],
      nutrients_per_serving: { calories: 72, protein: 6.3, fat: 4.8 },
    },
  };
  const ha = {
    async serviceResponse(service: string, data: Record<string, unknown>) {
      calls.push([service, data]);
      if (service.endsWith('get_food')) return foods[String(data.food_id)] ?? { error: 'missing' };
      if (service.endsWith('save_food')) return { food: { id: 'new-food' } };
      return { ok: service };
    },
    async callService() {},
  };
  const tools = new Tools({ audit: async () => {} } as any);
  registerNutritionTools(tools, new HomeAssistantNutrition(ha as any));
  const ctx = { session: 's', jobId: 'j', signal: new AbortController().signal };
  const call = (name: string, args: unknown) => tools.call(name, args, ctx);

  // Label per 100 g is saved as-is; the tracker scales the eaten 62.9 g.
  await call('food_log', {
    meal: 'snack',
    name: 'Galletas',
    nutrients: { calories: 480, protein: 6 },
    nutrients_per: { amount: 100, unit: 'g' },
    quantity: 62.9,
    unit: 'g',
  });
  assert.deepEqual(calls.at(-2), [
    'calorie_tracker.save_food',
    {
      name: 'Galletas',
      serving_amount: 100,
      serving_unit: 'g',
      calories: 480,
      protein: 6,
      kind: 'food',
    },
  ]);
  assert.deepEqual(calls.at(-1), [
    'calorie_tracker.log_food',
    { meal: 'snack', food_id: 'new-food', quantity: 62.9, unit: 'g' },
  ]);

  // 300 g rice (3 × 130) + 4 eggs (4 × 72) over 2 servings = 339 kcal per serving.
  await call('food_save', {
    name: 'Arroz con huevo',
    kind: 'recipe',
    recipe_servings: 2,
    ingredient_foods: [
      { food_id: 'rice', quantity: 0.3, unit: 'kg' },
      { food_id: 'egg', servings: 4 },
    ],
  });
  assert.deepEqual(calls.at(-1), [
    'calorie_tracker.save_food',
    {
      name: 'Arroz con huevo',
      serving_amount: 1,
      serving_unit: 'serving',
      calories: 339,
      protein: 16.65,
      carbohydrates: 42,
      fat: 9.6,
      kind: 'recipe',
      ingredients: ['0.3 kg Arroz', '4 × 1 unit Huevo'],
      recipe_servings: 2,
    },
  ]);
  await assert.rejects(
    call('food_save', {
      name: 'X',
      kind: 'recipe',
      recipe_servings: 1,
      ingredient_foods: [{ food_id: 'egg', quantity: 50, unit: 'g' }],
    }),
    /Unit 'g' does not fit/,
  );
});
