/** A point in user space. */
export type UserPoint = readonly [number, number];

/** The c operator's operands x1 y1 x2 y2 x3 y3. */
export type CurveOperands = readonly [number, number, number, number, number, number];

/**
 * The rules of the path construction operators (ISO 32000-1:2008, 8.5.2.1, Table 59), which what records a path and what flattens one share, so that both build the same path from the same operators.
 * Every operand is in user space.
 */
export abstract class PathConstruction {
  // The current point, the first point of the current subpath, whether that subpath is open, which h closes and a segment extends, and whether the last operator was m.
  private current: UserPoint | undefined = undefined;
  private start: UserPoint = [0, 0];
  private open = false;
  private moved = false;

  /** Begins a subpath at a point; with `replaces`, in place of the one the move just before it began, which has no segment. */
  protected abstract addMove(x: number, y: number, replaces: boolean): void;
  protected abstract addLine(x: number, y: number): void;
  protected abstract addCurve(operands: CurveOperands): void;
  protected abstract addClose(): void;

  /** The current point, or undefined before the first segment. */
  currentPoint(): UserPoint | undefined {
    return this.current;
  }

  /** m. Table 59: "If the previous path construction operator in the current path was also m, the new m overrides it; no vestige of the previous m operation remains in the path." */
  moveTo(x: number, y: number): void {
    this.addMove(x, y, this.moved);
    this.moved = true;
    this.open = true;
    this.current = this.start = [x, y];
  }

  // A segment extends the open subpath; after h, Table 59 says "Appending another segment to the current path shall begin a new subpath" at the closed subpath's start, and with no current point at all a curve's first control point starts one.
  private extend(x: number, y: number): void {
    if (!this.open) {
      const [startX, startY] = this.current ?? [x, y];
      this.moveTo(startX, startY);
    }
    this.moved = false;
  }

  /** l; with no current point it only moves there, rather than adding a line of no length that a stroke would cap. */
  lineTo(x: number, y: number): void {
    if (this.current === undefined) {
      this.moveTo(x, y);
      return;
    }
    this.extend(x, y);
    this.addLine(x, y);
    this.current = [x, y];
  }

  /** c; v and y pass the current point or the end point as the control point they omit. */
  curveTo(operands: CurveOperands): void {
    const [x1, y1, , , x3, y3] = operands;
    this.extend(x1, y1);
    this.addCurve(operands);
    this.current = [x3, y3];
  }

  /** h, and the closing that s, b and b* begin with (Table 60). Table 59: "If the current subpath is already closed, h shall do nothing", and with no subpath it closes none. */
  close(): void {
    if (!this.open) {
      return;
    }
    this.addClose();
    this.open = false;
    this.moved = false;
    this.current = this.start;
  }

  /** re: Table 59 gives it as "x y m, x+width y l, x+width y+height l, x y+height l, h", a complete subpath, whose m overrides one before it as any m does. */
  rectangle([x, y, width, height]: readonly [number, number, number, number]): void {
    this.moveTo(x, y);
    this.lineTo(x + width, y);
    this.lineTo(x + width, y + height);
    this.lineTo(x, y + height);
    this.close();
  }

  /** The rectangle [left bottom right top], such as a form's BBox (8.10.1), as re adds it. */
  box([left, bottom, right, top]: readonly [number, number, number, number]): void {
    this.rectangle([left, bottom, right - left, top - bottom]);
  }

  /** Applies a path construction operator, whose operands `at` gives by index. */
  operate(operator: string, at: (index: number) => number): void {
    if (operator === 'm') {
      this.moveTo(at(0), at(1));
    } else if (operator === 'l') {
      this.lineTo(at(0), at(1));
    } else if (operator === 'c') {
      this.curveTo([at(0), at(1), at(2), at(3), at(4), at(5)]);
    } else if (operator === 'v') {
      const [x, y] = this.current ?? [at(0), at(1)];
      this.curveTo([x, y, at(0), at(1), at(2), at(3)]);
    } else if (operator === 'y') {
      this.curveTo([at(0), at(1), at(2), at(3), at(2), at(3)]);
    } else if (operator === 'h') {
      this.close();
    } else {
      this.rectangle([at(0), at(1), at(2), at(3)]);
    }
  }
}
