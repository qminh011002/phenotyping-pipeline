import { describe, expect, it } from 'vitest';

import type { BBox } from '@/types/api';
import {
    boxesInRect,
    isLowConfidence,
    isShown,
    selectIndices,
} from '@/features/results/lib/bboxMath';

function box(bbox: [number, number, number, number], confidence = 0.9, origin?: 'user'): BBox {
    return { label: 'egg', bbox, confidence, ...(origin ? { origin } : {}) } as BBox;
}

describe('isLowConfidence', () => {
    it('flags model detections under 50%', () => {
        expect(isLowConfidence(box([0, 0, 1, 1], 0.49))).toBe(true);
        expect(isLowConfidence(box([0, 0, 1, 1], 0.5))).toBe(false);
    });

    it('never flags a box edited or drawn by hand', () => {
        expect(isLowConfidence(box([0, 0, 1, 1], 0.2, 'user'))).toBe(false);
    });
});

describe('boxesInRect', () => {
    const boxes = [box([0, 0, 10, 10]), box([20, 20, 30, 30]), box([50, 50, 60, 60])];
    const all = [0, 1, 2];

    it('selects every box the rectangle touches, corners in any order', () => {
        expect(boxesInRect(boxes, all, 25, 25, 5, 5)).toEqual([0, 1]);
    });

    it('only considers the listed indices', () => {
        expect(boxesInRect(boxes, [1, 2], 0, 0, 100, 100)).toEqual([1, 2]);
    });

    it('returns nothing for an empty area', () => {
        expect(boxesInRect(boxes, all, 35, 35, 45, 45)).toEqual([]);
    });
});

describe('isShown / selectIndices', () => {
    const boxes = [box([0, 0, 1, 1], 0.3), box([0, 0, 1, 1], 0.8), box([0, 0, 1, 1], 0.1, 'user')];

    it('keeps hand-made boxes whatever the threshold', () => {
        expect(selectIndices(boxes, (b) => isShown(b, 0.5))).toEqual([1, 2]);
    });

    it('picks the flagged boxes on screen', () => {
        expect(selectIndices(boxes, (b) => isShown(b, 0) && isLowConfidence(b))).toEqual([0]);
    });
});
