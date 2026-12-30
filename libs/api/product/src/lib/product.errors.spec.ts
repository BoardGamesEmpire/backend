import type { CodedHttpException } from '@bge/i18n';
import { HttpStatus } from '@nestjs/common';
import {
  productDescriptionTooLong,
  productGameLinkedTwice,
  productGameNotFound,
  productLanguageNotFound,
  productNotFound,
  productPlatformNotFound,
  productPlatformRequired,
  productServerOwnedStaysPublic,
  productVersionFollowsParent,
  productVersionHasNoLinks,
  productVersionNotNestable,
} from './product.errors';

describe('product refusals (#1571)', () => {
  it.each<[string, () => CodedHttpException, HttpStatus, string]>([
    ['a product that does not exist', () => productNotFound('p'), HttpStatus.NOT_FOUND, 'PRODUCT_NOT_FOUND'],
    [
      'a Plays link with no platform',
      () => productPlatformRequired(),
      HttpStatus.BAD_REQUEST,
      'PRODUCT_PLATFORM_REQUIRED',
    ],
    [
      'a version of a version',
      () => productVersionNotNestable(),
      HttpStatus.BAD_REQUEST,
      'PRODUCT_VERSION_NOT_NESTABLE',
    ],
    ['a link on a version', () => productVersionHasNoLinks(), HttpStatus.BAD_REQUEST, 'PRODUCT_VERSION_HAS_NO_LINKS'],
    [
      'a change to what a version copies',
      () => productVersionFollowsParent(),
      HttpStatus.BAD_REQUEST,
      'PRODUCT_VERSION_FOLLOWS_PARENT',
    ],
    ['a game that does not exist', () => productGameNotFound('g'), HttpStatus.NOT_FOUND, 'PRODUCT_GAME_NOT_FOUND'],
    [
      'a platform that does not exist',
      () => productPlatformNotFound('p'),
      HttpStatus.NOT_FOUND,
      'PRODUCT_PLATFORM_NOT_FOUND',
    ],
    [
      'a language that does not exist',
      () => productLanguageNotFound('l'),
      HttpStatus.NOT_FOUND,
      'PRODUCT_LANGUAGE_NOT_FOUND',
    ],
    [
      'a description over the cap',
      () => productDescriptionTooLong(1),
      HttpStatus.BAD_REQUEST,
      'PRODUCT_DESCRIPTION_TOO_LONG',
    ],
    ['a game linked twice', () => productGameLinkedTwice('g'), HttpStatus.BAD_REQUEST, 'PRODUCT_GAME_LINKED_TWICE'],
    [
      'narrowing an imported product',
      () => productServerOwnedStaysPublic(),
      HttpStatus.BAD_REQUEST,
      'PRODUCT_SERVER_OWNED_STAYS_PUBLIC',
    ],
  ])('answers %s with its status and code', (_case, build, status, code) => {
    const error = build();

    expect(error.getStatus()).toBe(status);
    expect(error.code).toBe(code);
  });
});
