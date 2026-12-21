/**
 * `ShapeSelection` lives in `region.ts`, next to `Region.getShape()` that builds it: the two
 * classes build each other, and in two files they imported each other (an import cycle).
 * This module keeps the old import path working.
 */
export { ShapeSelection } from './region';
