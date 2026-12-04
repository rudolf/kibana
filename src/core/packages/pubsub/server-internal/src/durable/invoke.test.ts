/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { settlements } from './invoke';

describe('settlements', () => {
  it('holds a key until its abandoned invocation has ended, then says so', async () => {
    const onSettled = jest.fn();
    const { track, settled } = settlements(onSettled);
    expect(settled(['a', 'b'])).toEqual(new Set(['a', 'b']));

    let end = () => {};
    track('a', new Promise<void>((resolve) => (end = resolve)));
    expect(settled(['a', 'b'])).toEqual(new Set(['b']));
    expect(onSettled).not.toHaveBeenCalled();

    end();
    await Promise.resolve();
    expect(settled(['a', 'b'])).toEqual(new Set(['a', 'b']));
    expect(onSettled).toHaveBeenCalledTimes(1);
  });
});
