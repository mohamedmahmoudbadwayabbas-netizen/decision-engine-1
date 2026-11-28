import { OntologyGraphSchema } from './schema.js';
const TEMPLATES = {
    ecommerce_supermarket: {
        vertical: 'ecommerce_supermarket',
        label: 'E-Commerce & Supermarket Retail',
        description: 'Working capital, warehouse storage, daily courier fulfillment capacity, lagged supplier MOQ restocking, and daily SLA targets.',
        questions: [
            {
                id: 'q_cash',
                prompt: 'What is your available working capital for inventory procurement?',
                target_type: 'resource',
                target_id: 'cash',
                default_value: 5000,
                unit: 'currency',
            },
            {
                id: 'q_warehouse',
                prompt: 'How many units of current inventory are in the warehouse?',
                target_type: 'resource',
                target_id: 'warehouse_space',
                default_value: 40,
                unit: 'units',
            },
            {
                id: 'q_fulfillment',
                prompt: 'What is your maximum daily fulfillment capacity?',
                target_type: 'resource',
                target_id: 'daily_fulfillment_capacity',
                default_value: 50,
                unit: 'orders/day',
            },
        ],
        baseGraph: OntologyGraphSchema.parse({
            horizon: { periods: 3, unit: 'day' },
            resources: [
                {
                    id: 'cash',
                    type: 'accumulating',
                    initial_value: 5000,
                    min_bound: 0,
                },
                {
                    id: 'warehouse_space',
                    type: 'accumulating',
                    initial_value: 40,
                    min_bound: 0,
                    max_bound: 150,
                },
                {
                    id: 'daily_fulfillment_capacity',
                    type: 'instantaneous_capacity',
                    initial_value: 0,
                    max_bound: 50,
                },
            ],
            activities: [
                {
                    id: 'procure_stock',
                    var_type: 'integer',
                    lower_bound: 0,
                    upper_bound: 100,
                    min_batch_if_active: 10,
                    objective_coeff: -40,
                    resource_impacts: [
                        { resource_id: 'cash', per_unit: -40, lag: 0 },
                        { resource_id: 'warehouse_space', per_unit: 1, lag: 1 },
                    ],
                },
                {
                    id: 'fulfill_orders',
                    var_type: 'integer',
                    lower_bound: 0,
                    upper_bound: 60,
                    min_batch_if_active: 0,
                    objective_coeff: 110,
                    resource_impacts: [
                        { resource_id: 'warehouse_space', per_unit: -1, lag: 0 },
                        { resource_id: 'cash', per_unit: 110, lag: 0 },
                        { resource_id: 'daily_fulfillment_capacity', per_unit: 1, lag: 0 },
                    ],
                },
            ],
            coupling_constraints: [
                {
                    id: 'daily_sla_target',
                    terms: [{ activity_id: 'fulfill_orders', coeff: 1, lag: 0 }],
                    operator: 'geq',
                    rhs: 20,
                    soft_penalty: 25,
                },
            ],
        }),
    },
    manufacturing_fmcg: {
        vertical: 'manufacturing_fmcg',
        label: 'FMCG Manufacturing & Plant Scheduling',
        description: 'Raw material inventory, finished goods storage, shift line hours, batch production with MOQ, and dispatch.',
        questions: [
            {
                id: 'q_raw',
                prompt: 'What is your starting raw material stock?',
                target_type: 'resource',
                target_id: 'raw_material_stock',
                default_value: 100,
                unit: 'kg',
            },
            {
                id: 'q_finished',
                prompt: 'What is your starting finished goods inventory?',
                target_type: 'resource',
                target_id: 'finished_goods_storage',
                default_value: 20,
                unit: 'cases',
            },
        ],
        baseGraph: OntologyGraphSchema.parse({
            horizon: { periods: 3, unit: 'shift' },
            resources: [
                {
                    id: 'raw_material_stock',
                    type: 'accumulating',
                    initial_value: 100,
                    min_bound: 0,
                },
                {
                    id: 'finished_goods_storage',
                    type: 'accumulating',
                    initial_value: 20,
                    min_bound: 0,
                    max_bound: 200,
                },
                {
                    id: 'production_line_hours',
                    type: 'instantaneous_capacity',
                    initial_value: 0,
                    max_bound: 16,
                },
            ],
            activities: [
                {
                    id: 'produce_batch',
                    var_type: 'integer',
                    lower_bound: 0,
                    upper_bound: 80,
                    min_batch_if_active: 10,
                    objective_coeff: -15,
                    resource_impacts: [
                        { resource_id: 'raw_material_stock', per_unit: -2, lag: 0 },
                        { resource_id: 'production_line_hours', per_unit: 0.25, lag: 0 },
                        { resource_id: 'finished_goods_storage', per_unit: 1, lag: 1 },
                    ],
                },
                {
                    id: 'dispatch_goods',
                    var_type: 'integer',
                    lower_bound: 0,
                    upper_bound: 80,
                    min_batch_if_active: 0,
                    objective_coeff: 45,
                    resource_impacts: [{ resource_id: 'finished_goods_storage', per_unit: -1, lag: 0 }],
                },
            ],
            coupling_constraints: [
                {
                    id: 'min_dispatch_sla',
                    terms: [{ activity_id: 'dispatch_goods', coeff: 1, lag: 0 }],
                    operator: 'geq',
                    rhs: 15,
                    soft_penalty: 10,
                },
            ],
        }),
    },
    logistics_fleet: {
        vertical: 'logistics_fleet',
        label: 'Last-Mile Logistics & Courier Fleet',
        description: 'Fuel budget, daily courier shift hours, standard vs. refrigerated delivery runs, and daily SLA targets.',
        questions: [
            {
                id: 'q_fuel',
                prompt: 'What is your available fuel budget?',
                target_type: 'resource',
                target_id: 'fuel_budget',
                default_value: 1200,
                unit: 'currency',
            },
            {
                id: 'q_hours',
                prompt: 'How many total courier shift hours are available per day?',
                target_type: 'resource',
                target_id: 'courier_shift_hours',
                default_value: 40,
                unit: 'hours',
            },
        ],
        baseGraph: OntologyGraphSchema.parse({
            horizon: { periods: 2, unit: 'day' },
            resources: [
                {
                    id: 'fuel_budget',
                    type: 'accumulating',
                    initial_value: 1200,
                    min_bound: 0,
                },
                {
                    id: 'courier_shift_hours',
                    type: 'instantaneous_capacity',
                    initial_value: 0,
                    max_bound: 40,
                },
            ],
            activities: [
                {
                    id: 'standard_delivery_run',
                    var_type: 'integer',
                    lower_bound: 0,
                    upper_bound: 30,
                    min_batch_if_active: 0,
                    objective_coeff: 60,
                    resource_impacts: [
                        { resource_id: 'fuel_budget', per_unit: -15, lag: 0 },
                        { resource_id: 'courier_shift_hours', per_unit: 1, lag: 0 },
                    ],
                },
                {
                    id: 'refrigerated_delivery_run',
                    var_type: 'integer',
                    lower_bound: 0,
                    upper_bound: 20,
                    min_batch_if_active: 2,
                    objective_coeff: 95,
                    resource_impacts: [
                        { resource_id: 'fuel_budget', per_unit: -30, lag: 0 },
                        { resource_id: 'courier_shift_hours', per_unit: 1.5, lag: 0 },
                    ],
                },
            ],
            coupling_constraints: [
                {
                    id: 'daily_delivery_sla',
                    terms: [
                        { activity_id: 'standard_delivery_run', coeff: 1, lag: 0 },
                        { activity_id: 'refrigerated_delivery_run', coeff: 1, lag: 0 },
                    ],
                    operator: 'geq',
                    rhs: 25,
                    soft_penalty: 20,
                },
            ],
        }),
    },
};
export function listVerticalTemplates() {
    return Object.values(TEMPLATES).map((tpl) => structuredClone(tpl));
}
export function getVerticalTemplate(vertical) {
    return structuredClone(TEMPLATES[vertical]);
}
export function instantiateTemplate(vertical, overrides = {}) {
    const cloned = structuredClone(TEMPLATES[vertical].baseGraph);
    if (overrides.horizonPeriods !== undefined) {
        cloned.horizon.periods = overrides.horizonPeriods;
    }
    if (overrides.initialValues) {
        const resourceIds = new Set(cloned.resources.map((r) => r.id));
        for (const [resId, value] of Object.entries(overrides.initialValues)) {
            if (!resourceIds.has(resId)) {
                throw new Error(`Template "${vertical}" does not have resource "${resId}" for initialValues override`);
            }
            const res = cloned.resources.find((r) => r.id === resId);
            if (res) {
                res.initial_value = value;
            }
        }
    }
    return OntologyGraphSchema.parse(cloned);
}
