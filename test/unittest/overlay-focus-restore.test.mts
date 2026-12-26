/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/overlay-focus-restore.test.mts
 *
 * Locks the pure overlay-close terminal focus-restoration guard used by App.tsx
 * so closing Settings into the Prompt panel (or closing any overlay after focus
 * has already moved into an editable/Prompt element) never steals focus back to
 * a terminal on the next animation frame.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  isEditableOrPromptFocusElement,
  shouldRestoreTerminalFocusOnOverlayClose
} from '../../src/terminal/focus-coordinator.ts'

test('OFR-U01: restores terminal focus when overlay closed cleanly without switching to Prompt or focusing an editable element', () => {
  assert.equal(
    shouldRestoreTerminalFocusOnOverlayClose({
      overlayStillOpen: false,
      switchedToPromptPanel: false,
      activeElementIsEditableOrPrompt: false
    }),
    true
  )
})

test('OFR-U02: skips terminal focus restore when closing Settings transitioned into the Prompt panel', () => {
  assert.equal(
    shouldRestoreTerminalFocusOnOverlayClose({
      overlayStillOpen: false,
      switchedToPromptPanel: true,
      activeElementIsEditableOrPrompt: false
    }),
    false
  )
})

test('OFR-U03: skips terminal focus restore when focus is already inside an editable control or Prompt notebook', () => {
  assert.equal(
    shouldRestoreTerminalFocusOnOverlayClose({
      overlayStillOpen: false,
      switchedToPromptPanel: false,
      activeElementIsEditableOrPrompt: true
    }),
    false
  )
})

test('OFR-U04: skips terminal focus restore when the overlay reopened before the animation frame ran', () => {
  assert.equal(
    shouldRestoreTerminalFocusOnOverlayClose({
      overlayStillOpen: true,
      switchedToPromptPanel: false,
      activeElementIsEditableOrPrompt: false
    }),
    false
  )
})

test('OFR-U05: isEditableOrPromptFocusElement recognizes plaintext-only contenteditable, inputs, and Prompt notebook descendants while allowing body and sidebar buttons', () => {
  assert.equal(isEditableOrPromptFocusElement(null), false)

  const bodyEl = {
    tagName: 'BODY',
    isContentEditable: false,
    closest: () => null
  } as unknown as Element
  assert.equal(isEditableOrPromptFocusElement(bodyEl), false)

  const sidebarButtonEl = {
    tagName: 'BUTTON',
    isContentEditable: false,
    closest: () => null
  } as unknown as Element
  assert.equal(isEditableOrPromptFocusElement(sidebarButtonEl), false)

  const plainTextEditableEl = {
    tagName: 'DIV',
    isContentEditable: true,
    closest: (selector: string) =>
      selector.includes('[contenteditable]:not([contenteditable="false"])') ? ({} as Element) : null
  } as unknown as Element
  assert.equal(isEditableOrPromptFocusElement(plainTextEditableEl), true)

  const plainTextEditableViaClosestOnly = {
    tagName: 'DIV',
    isContentEditable: false,
    closest: (selector: string) =>
      selector.includes('[contenteditable]:not([contenteditable="false"])') ? ({} as Element) : null
  } as unknown as Element
  assert.equal(isEditableOrPromptFocusElement(plainTextEditableViaClosestOnly), true)

  const promptTitleInput = {
    tagName: 'INPUT',
    isContentEditable: false,
    closest: (selector: string) => (selector.includes('input') ? ({} as Element) : null)
  } as unknown as Element
  assert.equal(isEditableOrPromptFocusElement(promptTitleInput), true)

  const promptNotebookButton = {
    tagName: 'BUTTON',
    isContentEditable: false,
    closest: (selector: string) => (selector.includes('.prompt-notebook') ? ({} as Element) : null)
  } as unknown as Element
  assert.equal(isEditableOrPromptFocusElement(promptNotebookButton), true)

  const fallbackInputWithoutClosest = {
    tagName: 'TEXTAREA',
    isContentEditable: false
  } as unknown as Element
  assert.equal(isEditableOrPromptFocusElement(fallbackInputWithoutClosest), true)
})
