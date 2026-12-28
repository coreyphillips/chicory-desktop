import React, { memo } from 'react';
import type { PropsWithChildren } from 'react';
import { StyleSheet, View } from 'react-native';
import Reanimated, { useAnimatedStyle } from 'react-native-reanimated';
import type { SharedValue } from 'react-native-reanimated';
import Svg, { Path } from 'react-native-svg';
import { GLYPHS, strokeFor } from '../../design/glyphs';
import { fract, useLoop, wave } from '../../motion/loops';
import { durations } from '../../motion/tokens';

/**
 * Glyphs that keep moving while what they mark lasts (REDESIGN.md 4,
 * Animated glyphs). Each moving part is drawn on a layer of its own and only
 * the view around it moves, by transform, on one loop. The loop rests under
 * Reduce Motion and while nobody can see it, leaving the glyph whole and
 * still.
 */

/** The clock's minute hand goes round once in this long while it waits. */
const TURN_MS = 6000;
/** How far, on the 24 grid, each half of the unplug drifts from the other. */
const DRIFT = 1.5;

function svgProps(size: number, color: string) {
  return {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: color,
    strokeWidth: strokeFor(size),
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  };
}

/** A `size` point square that screen readers pass over; its owner speaks. */
function Frame({ size, children }: PropsWithChildren<{ size: number }>) {
  return (
    <View
      style={{ width: size, height: size }}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {children}
    </View>
  );
}

/** One part of a glyph, drawn still on a layer that moves as `move` says. */
function Layer({
  d,
  size,
  color,
  loop,
  move,
}: {
  d: string;
  size: number;
  color: string;
  loop: SharedValue<number>;
  move: (t: number) => { rotate: string } | { translateX: number };
}) {
  const style = useAnimatedStyle(() => ({
    transform: [move(loop.get())],
  }));
  return (
    <Reanimated.View style={[StyleSheet.absoluteFill, style]}>
      <Svg {...svgProps(size, color)}>
        <Path d={d} />
      </Svg>
    </Reanimated.View>
  );
}

const [FACE, MINUTE, HOUR] = GLYPHS.clock;

/**
 * The clock of something that waits, such as money still arriving or a
 * funding not yet confirmed: the face and the hour hand hold still while the
 * minute hand goes round once every 6s.
 */
export const WaitingClock = memo(function WaitingClockView({
  size,
  color,
}: {
  size: number;
  color: string;
}) {
  const turn = useLoop(TURN_MS, true);
  return (
    <Frame size={size}>
      <Svg {...svgProps(size, color)}>
        <Path d={FACE.d} />
        <Path d={HOUR.d} />
      </Svg>
      <Layer
        d={MINUTE.d}
        size={size}
        color={color}
        loop={turn}
        move={t => {
          'worklet';
          return { rotate: `${fract(t) * 360}deg` };
        }}
      />
    </Frame>
  );
});
WaitingClock.displayName = 'WaitingClock';

const [LEFT, RIGHT, SPARK] = GLYPHS.unplug;

/**
 * A connection that is away, such as the primary node: the plug's halves
 * drift apart and back over 1800ms around a still spark.
 */
export const Unplugged = memo(function UnpluggedView({
  size,
  color,
}: {
  size: number;
  color: string;
}) {
  // Out and back once each 1800ms.
  const apart = useLoop(durations.pulse, true);
  const reach = (DRIFT * size) / 24;
  return (
    <Frame size={size}>
      <Svg {...svgProps(size, color)}>
        <Path d={SPARK.d} />
      </Svg>
      <Layer
        d={LEFT.d}
        size={size}
        color={color}
        loop={apart}
        move={t => {
          'worklet';
          return { translateX: -reach * wave(t) };
        }}
      />
      <Layer
        d={RIGHT.d}
        size={size}
        color={color}
        loop={apart}
        move={t => {
          'worklet';
          return { translateX: reach * wave(t) };
        }}
      />
    </Frame>
  );
});
Unplugged.displayName = 'Unplugged';

/** How far a bar or a dot fades as it blinks. */
const BLINK = 0.65;

/**
 * Part `k` of `count` at `t`: together they blink once a cycle, and in turn
 * each takes its own share of it. Whole at rest, either way.
 */
export function blinkAt(t: number, k: number, count: number, inTurn: boolean) {
  'worklet';
  const at = fract(t);
  const own = inTurn ? Math.min(1, Math.max(0, at * count - k)) : at;
  return 1 - BLINK * wave(own);
}

function Blinking({
  d,
  size,
  color,
  loop,
  k,
  count,
  inTurn,
}: {
  d: string;
  size: number;
  color: string;
  loop: SharedValue<number>;
  k: number;
  count: number;
  inTurn: boolean;
}) {
  const style = useAnimatedStyle(
    () => ({ opacity: blinkAt(loop.get(), k, count, inTurn) }),
    [k, count, inTurn],
  );
  return (
    <Reanimated.View style={[StyleSheet.absoluteFill, style]}>
      <Svg {...svgProps(size, color)}>
        <Path d={d} />
      </Svg>
    </Reanimated.View>
  );
}

/**
 * The vessel with what keeps it: two bars that blink together for a channel
 * on hold, once every 1600ms, and three dots that take turns while a transfer
 * is being checked. It lasts, so it rests with the ambient clock, whole.
 */
export const Barred = memo(function BarredView({
  name,
  size,
  color,
}: {
  name: 'onHold' | 'checking';
  size: number;
  color: string;
}) {
  const inTurn = name === 'checking';
  const blink = useLoop(inTurn ? durations.pulse : durations.halo, true, true);
  const [pill, ...parts] = GLYPHS[name];
  return (
    <Frame size={size}>
      <Svg {...svgProps(size, color)}>
        <Path d={pill.d} />
      </Svg>
      {parts.map(({ id, d }, k) => (
        <Blinking
          key={id}
          d={d}
          size={size}
          color={color}
          loop={blink}
          k={k}
          count={parts.length}
          inTurn={inTurn}
        />
      ))}
    </Frame>
  );
});
Barred.displayName = 'Barred';
