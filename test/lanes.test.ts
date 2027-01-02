import { describe, expect, it } from 'vitest';
import { Lanes } from '../src/lanes';

/** Tasks that run until they are let go. */
function crowd(lanes: Lanes) {
  const running: (() => void)[] = [];
  const order: number[] = [];
  const ask = (n: number) =>
    lanes.run(async () => {
      order.push(n);
      await new Promise<void>((resolve) => running.push(resolve));
    });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const finish = async (count = running.length) => {
    running.splice(0, count).forEach((go) => go());
    await settle();
  };
  return { ask, finish, order, running, settle };
}

describe('lanes', () => {
  it('run as many as they are told, in the order asked', async () => {
    const { ask, finish, order, running, settle } = crowd(new Lanes(2));
    [1, 2, 3, 4].forEach((n) => void ask(n));
    await settle();
    expect(order).toEqual([1, 2]);
    await finish();
    expect(order).toEqual([1, 2, 3, 4]);
    expect(running).toHaveLength(2);
  });

  it('widen while the node keeps up, and no further than told', async () => {
    const { ask, finish, running, settle } = crowd(new Lanes(2, { most: 6, turnedAway: () => 0 }));
    for (let n = 0; n < 40; n++) void ask(n);
    await settle();
    expect(running).toHaveLength(2);
    await finish();
    expect(running).toHaveLength(4);
    await finish();
    expect(running).toHaveLength(6);
    await finish();
    expect(running).toHaveLength(6);
  });

  it('go back to half when the node turns questions away, and never below the start', async () => {
    let turnedAway = 0;
    const lanes = new Lanes(2, { most: 8, turnedAway: () => turnedAway });
    const { ask, finish, running, settle } = crowd(lanes);
    for (let n = 0; n < 80; n++) void ask(n);
    await settle();
    await finish();
    await finish();
    expect(running).toHaveLength(8);
    turnedAway = 3;
    await finish();
    expect(running).toHaveLength(4);
    turnedAway = 4;
    await finish();
    expect(running).toHaveLength(2);
    turnedAway = 5;
    await finish();
    expect(running).toHaveLength(2);
  });
});
