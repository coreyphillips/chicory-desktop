import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import Reanimated from 'react-native-reanimated';
import { copy } from '../../design/copy';
import { haptics } from '../../design/haptics';
import { palette } from '../../design/palette';
import { inlineAmount } from '../../glyphs/InlineAmount';
import { WhisperButton } from '../../glyphs/Whisper';
import { riseIn, sceneOut } from '../../motion/presets';
import { HOLD_TILE } from '../../stage/layout';
import { MASK, radius, space, type as typography } from '../../theme';
import type { Unit } from '../../theme';
import { Barred } from '../send/LoopingGlyphs';
import type { HoldVisual } from './visual';

const GLYPH = 18;
/** How much the figure grows with the text size, as the vessel's do. */
const FIGURE_SCALE = 1.4;

/**
 * A channel on hold after a cancelled transfer, or being checked for one, as
 * the honey tile under the vessel (REDESIGN.md 6, Wallet health): the vessel's
 * own shape, barred or waiting, and what is held. That figure is all there is
 * to read. A long press whispers why, a screen reader hears it with the figure,
 * and a tap opens Settings on Channel recovery, where the way out is. It cannot
 * be dismissed: it goes when the channel does, or takes payments again.
 *
 * `compact` draws it lower, in a window with no room to spare, and lets its
 * target reach over the gaps around it (`HOLD_TILE`).
 */
export function HoldTile({
  hold,
  unit,
  symbol,
  masked,
  compact,
  onOpen,
}: {
  hold: HoldVisual;
  unit: Unit;
  symbol: boolean;
  masked: boolean;
  compact: boolean;
  /** Opens Channel recovery; absent while out of use. */
  onOpen?: () => void;
}) {
  return (
    <Reanimated.View
      entering={riseIn()}
      exiting={sceneOut()}
      style={styles.row}
    >
      <WhisperButton
        words={hold.words}
        accessibilityLabel={masked ? hold.hidden : hold.label}
        accessibilityHint={copy.home.hold.hint}
        onPress={
          onOpen
            ? () => {
                haptics.tick();
                onOpen();
              }
            : undefined
        }
        style={compact ? styles.compactTarget : styles.target}
      >
        <View
          {...{ dataSet: { holdTile: hold.state } }}
          style={[styles.tile, compact && styles.compact]}
        >
          <Barred name={hold.glyph} size={GLYPH} color={palette.honey} />
          {hold.sats > 0 ? (
            <Text style={styles.figure} maxFontSizeMultiplier={FIGURE_SCALE}>
              {masked
                ? MASK
                : inlineAmount(hold.sats, unit, symbol, FIGURE_SIZE)}
            </Text>
          ) : null}
        </View>
      </WhisperButton>
    </Reanimated.View>
  );
}

const FIGURE_SIZE = typography.label.fontSize;

const styles = StyleSheet.create({
  row: { alignItems: 'center' },
  // The pill is drawn inside a target of the least a control gets (REDESIGN.md
  // 3.4).
  target: { minHeight: HOLD_TILE.target, justifyContent: 'center' },
  compactTarget: {
    minHeight: HOLD_TILE.target,
    marginVertical: (HOLD_TILE.compact - HOLD_TILE.target) / 2,
    justifyContent: 'center',
  },
  tile: {
    minWidth: 56,
    height: HOLD_TILE.height,
    paddingHorizontal: space.sm,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space.xs,
    borderRadius: radius.round,
    backgroundColor: palette.honeySoft,
  },
  compact: { height: HOLD_TILE.compact },
  figure: { ...typography.label, color: palette.honey },
});
