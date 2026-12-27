import type { Budget, LoadOptions, LoadWarning, LoadedDocument, PdfDirectObject, PlacePageOptions, SaveOptions } from '@pdfwright/core';
import type { PagePaint } from '@pdfwright/core/inspect';
import type { RenderPageOptions } from '@pdfwright/core/render';
import type { TestObject, TestSection } from '@pdfwright/core/testing';

import {
  CHARGE_REVISION,
  InvalidArgumentError,
  ParseError,
  PdfDictionaryEntries,
  ResourceLimitError,
  UnsupportedFeatureError,
  createBudget,
  createDocument,
  embedFont,
  loadDocument,
  parseOpenTypeFont,
  pdfArray,
  pdfDate,
  pdfDictionary,
  pdfInteger,
  pdfName,
  pdfReal,
  pdfReference,
  pdfString,
  placePage,
  prepareFlateImage,
  prepareJpegImage,
  pt,
  readMetadata,
  readTextString,
  rect,
  setMetadata,
  srgbProfileBytes,
} from '@pdfwright/core';
import { deflateZlib } from '@pdfwright/core/codec';
import {
  compareDocuments,
  createGlyphOutlineReader,
  extractText,
  listColorants,
  listFonts,
  listOptionalContent,
  walkGeometry,
  walkPaints,
} from '@pdfwright/core/inspect';
import { checkPdfX4, convertToCmyk, preparePdfX4Pages, writeGtsPdfxOutputIntent } from '@pdfwright/core/print';
import { renderPage } from '@pdfwright/core/render';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '@pdfwright/core/testing';
import { assert, expect, it } from 'vitest';

import displayP3Bytes from '../../../tests/fixtures/icc/DisplayP3-v4.icc?icc-bytes';
import fograBytes from '../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import outputProfileBytes from '../../../tests/fixtures/icc/synthetic-cmyk.icc?icc-bytes';

import expected from './chargeRevisionCharges.json';
import { keptFormContentPage, keptFormCountPage } from './content/testing/keptFormContentFixture.ts';
import { internalsOf } from './document/documentInternals.ts';
import { imageJpeg } from './document/testing/encodedImageFixture.ts';
import { largeCidPage, largeCollectionCidPage, largeCollectionCidProvider } from './font/testing/largeCidPage.ts';
import { nonFiniteOutlinePage } from './font/testing/nonFiniteOutlinePage.ts';
import { postNamedGlyphPage } from './font/testing/postNamedGlyphPage.ts';
import { gammaCurveTag, rgbProfileWithCurve, withMalformedCopyright } from './testing/iccProfileBytes.ts';
import { AC_EOB, DC_CATEGORIES, dcBits, dcJpeg, entropyBytes, Q_EIGHT, sof, sos } from './testing/jpegFixture.ts';
import { sharedConversionPage } from './testing/sharedConversionPage.ts';
import { syntheticCffTable } from './testing/syntheticCff.ts';
import { syntheticTrueType } from './testing/syntheticTrueType.ts';
import { textPdfBytes } from './testing/textPdf.ts';

const revisionMessage = 'Raise CHARGE_REVISION and record the new charges when a change to charges is intended.';
const { 'walkPaints.formContentPastCount': expectedFormCountCharge, ...expectedCharges } = expected.charges;
const expectedInputs = {
  paintsSource: '6c91e1623913408840822babfb384a5b84937a29a0af1006d5a7d68ddc37d8bd',
  convertedImageSource: '80da9c7c3ef06b0f6fb669dd578b8fdb3af2d303463cd0fe618857b7507c2cf9',
  convertedImageFallbackSource: '1d6212172f56eb73d28d043e864ce07166fadbb6abc6b443b0d74e973baeb3cc',
  sharedPagesSource: '3a5dffe53b82b3b0bdfb0f870c47d07a63c7e230f8833e4d0edba362677de1d1',
  matteSource: 'c6cc966fec570d5e23b88cc3742a36d64bffac69b506bb987b378e5300828307',
  chainedConversionSource: '06ed019b5fbcf11f0730f9aa69012bc1146e4ac949b77faae14d144e84c608cc',
  filteredImagesSource: '59c91f462b8600993e29b099536e3be899f21fbc58de851f35e104616dacff94',
  inlineNamesSource: '8db5e1569524a93e5cb24e6250f4bb2429732085a781d277ee267105ad563f19',
  filterNamesSource: '5e82d64205d2ffa703e0836060f508c89d82a4a6a16887c3079b030498afb8f1',
  sharedConversionSource: '6afcd800f5cf8bc253d3c14d62a62f6336f59a836f7f244195a54582af409205',
  conversionFunctionsSource: '9c29278a5eb8e9db97ea9c0a5b49f7132c15bd1bdb31f9594190a53dbf86f3d9',
  smallMeshSource: '3c2edc6e94b54ed2c630d9172ec68f2566fbfe74061d3aa398b83ad59f5a97ba',
  returningMeshSource: '11988746677b1ff2b26d3951a6d173295f8d0b3c692488247f490a1b6cf492dc',
  sharedShadingsSource: 'aef92df1baabd7ab793e8e8c2196b815c51ad8ba7d3f79d92078ef5875e343cd',
  defaultShadingsSource: '8590fb2c40668d8919639c0ce16399c7b3edde76303aa98af88ae5891f1e71bc',
  shadingColorantsSource: '7e21c02e076c9bdf8d0eb0da65e94458441bf5f090e5e5c0ec1599bb742ea901',
  calibratedMaskSource: '39b96f6a04db39baca1a7ae8606e606ad52e259ba7f60b724c4b6e2865dc8d70',
  inlineLzwAppearancesSource: 'fefb54981be20157cfe88ccec15d0312c1c1a6da8db0e6ee9772b4e533afb646',
  sharedAppearancesSource: '0698a62769272bfabca49984de8597782a7a09bc80c7f2ce2f9019631d4543cd',
  sharedAnnotsSource: '1e743672d2bff78aeaaa07d197d0e536904061bfa72aecd59c15fe8e0fa1d210',
  pageDependentAnnotsSource: '34eafa0e79c5f83baf2019657cb8c089dc92b5b42d966e9893415954c71a74f8',
  utf8TextSource: 'f330aba0aff8fcdd20b6bb7a82cdd54361c19f990ec127f47bc786e1f1455518',
  severalIntentsSource: 'e70d3878817e12bb42ab44dad8f4a62ff17b165105e5747a3732df47de250f7a',
  javascriptNameTreeSource: 'c0bb8e72b255c1685e7934745149e87ff127ef2a6f65ea231a754200c004e962',
  lzwFilterFoundSource: 'c2f81658c53fab91e44720fbb23725061e13990c991f158f6d8b0a2b01011aaf',
  xmpPacketSource: '3a640695742a18361fc166d8d2818447df8c1f3bd931c699a146b46d62b47e48',
  packetHeadersSource: 'e4af03b636344074fa449bf2e7046b4cbe8140e47ad434b2d9a56ff4d8afc752',
  keptFormContentSource: '256935c34cb9811d734269160281056da69e6cb221093f682e4366c3532e5d43',
  formContentPastBoundSource: '2d38e6d5a76fd1aaa3d5986208c026dd91f79576f674e868a8f2bbbb3d5a22d5',
  textSource: 'e0f14616bf13cc67a923ada6e8193d79341b6af53f21c40b12d179583e70eeea',
  objectsSource: 'e05826ff53b352e2d6e708927aecb951407f58419712a409532ab4c8bfe511bc',
  twoObjectStreamsSource: 'f3de15ed1191d56a09ce62e5a463f06f0696a3c2e98241b1e12aa6a6bae944d6',
  filtersSource: 'f66274a1ecdf1f63c3e1b85cedf5522c113578d135cad859b07e75baac37375f',
  unknownFilterSource: 'b454bf4a8ee3239cb575a848c48e6a4eda71e51651fe4726050f0b50cec94a10',
  sharedParametersSource: '5b1abccda17fc06a9ac11af9b2b05e48fe2c491a47f8f1d2dbe5196c15f01429',
  parameterStringSource: 'c72be473929759463ebc7e87a4b7b6cc92761d692ddbb2188adb509c5b2feab0',
  unreachedSpaceSource: '9e99ff28a2024d3e3eb58fccc250063b381adbacea719a61d6c4cc6275398c97',
  comparedSpacesSourceA: '14387ab917e5ce529e0326443082799c446e4468caa0ee38e1d28093f51f1195',
  comparedSpacesSourceB: '77e2f2517d316a19857fa0472b374e648b0ff964b504938f47709d12c0009336',
  readElsewhereSourceA: '108a09085d9296e936bb7c019a4f73c44f8c80976be737a289b7f0741cf38fa1',
  readElsewhereSourceB: 'b35fffb2c27cef49044091f7ca8ee4cb4591072349265aaba28fed20e9cbb499',
  sharedMaskSource: 'b635dd1ffe2f0d08a8daf93061e786eb74892d7ec75e5e9f4a11f9a1016b3fa2',
  inheritingGlyphsSource: 'df03a68a677d49edc86f5c730c2d7f1a58c67fdf578bb7f1ecb1351568515109',
  refusedPredictorSource: 'd812d9035f0af286070888c3df593eff7ac5c414f99cef7de62ce57aba84afa7',
  arrayFilterObjectStreamSource: '53e853232b0829b90ba843df90987243e1f6354d33ef818741971c28d9b380cf',
  arrayFilterFontSource: 'd5b38a810e76a2bc4ae283e5005b7ab98194ec805183398b4d305a444edec975',
  imageRowsSource: '218218ac1e578240aa34ad6b9ad7c9530062256b83fe6ff43490b093c29f2911',
  unfilteredImageRowsSource: 'f1255a47dcaa56183b5880fa76c2deed295c6fd167d6d70d22e3ff8879eee398',
  failedPredictorImageSource: 'affcd243299719ab46cb07cfa4b9ca6b9d4e1b7a6fe26104869df14ad2f5dc5d',
  trailerStepImageSource: '4121b1c49854e9b1379394aeff23877a1f03f5020917da5f45b119fe82ddb5f8',
  dctImageRowsSource: 'be946f7135f6efd3e132af28b0078d84e2b68b52daf355a463f422fdc578d810',
  colorSpaceRangeImageSource: '20e409c2d75eaee8fdf8be259f937ebdb62db5fe1ecd4a4cff6359ab9309dc2e',
  wrongLengthSource: '2df71fd1dfbecc6319bc429506ac5a81cbb527b44730b6b4c121326635dd00b3',
  operatorArraysSource: 'df326de804d2ceaaeb963394b4f1f96ee8608fce3fe6bb5f9e4f8d9b08e60e47',
  narrowedClipsSource: 'f9b527cfae16ee98ae78fb5e73c3ae66df2212ad884790fb39356dfbe3eb9d46',
  overriddenMoveSource: '37577244f842ef22382d8119da76029e299063af036c0fcd6d7180299e940cec',
  lineWithoutPointSource: '0ff3cca279d68cfebb521fb8e8805e316eb0ad4b9d6fd87b605026108c78ded4',
  colorantTextSource: 'b09fdac1f9d2bd98306e8fd238e72a14a7706fe18cc1d1eb4f755d71ab8cc93f',
  overprintedTextSource: '18380d384533a34a845d9dd4c53ae5b3bd0ac7f942b57aa1a724a29c3405d651',
  groupedTextSource: 'ab82664597fa731d16b9023b1c44546edcaaffa3f5d17303c4fb8a9afe65e750',
  sharedPatternSpaceSource: 'f892d564cf3c89d4b62b83cbab2c8ed0d20c09b885b01efd1ee388ad1a65b963',
  blankRunSource: '3de8dc4e698c80408d1bf8cba23411e45ad2635bf435bca2ea3bac8fd9e8707d',
  keywordBlanksSource: 'b33f36574d9358c6867339c37f08dec8e3d08a6d42627eab3b4f9a5e945ceaa6',
  missingEndobjSource: 'dc32e5d0835793513a35a2dcd7c5d05d6c572e3c836fd8eb970f072b2eb462bf',
  afterLastEndstreamSource: '78eb8f7486421b35255daf30999b9c55d78e8c8137e6e0af48357c8e4c5c4912',
  junkBeforeHeaderSource: '23ccaaa794e560435de81abadb5dc6c1836f91e35134c27b9787fa841fd6e56e',
  startxrefBeforeTailSource: '1e6307f9f8161fbf71b3901d914a220723438736008a0b2c6b138d3409d0e731',
  blankBeforeSectionSource: 'b01d6ca7f315ee42ba88440bed163e6e7347f8d8d099c4af452530e8d56ac1cf',
  correctedAcrossBlanksSource: 'ca3a330e58659123a6ccd9ec65c53b83ddd1fc3b8453d1b6b75f4c830f9e8472',
  paddedLengthSource: '33133b581574a712bc3e9648191c48c3ded24fcd9a4ae1fcf784d21b7ae2f787',
  tintsSource: '6d384fbdf5fbf7b1d207bf44acd57ef79cbc4a733f8cf3ab80f0628145ad7f47',
  sharedColorantsSource: 'bc5559975c912ee32a15de1f962925397bc04c9b9c2a680b69642985fefb645f',
  colorantNamesSource: '5cea6e98efd2ebbc2ac103e71a6bcb643398b9e23aef480050e62ecc1b6944aa',
  tintsInObjectStreamsSource: '0f960f4520498e5c7ac2e35e81db7903c66b7d21d3789b514a5dfe0f883ddfd1',
  interleavedObjectStreamsSource: '01bd42562eebaf25063cb33ac242fc40956e54b604466eac23920cf99060f64b',
  longNamesSource: 'dffadf002ce19ebf684fc35c42758bd255b22ab9e62e28ae75a062eb38064512',
  namesPastSharedSource: '7b0a91715f12b6f0e37293e7b2fc428c8ff07146f12862f8f87472baf19dc3b4',
  longNamesPastBoundSource: '1b45c32dcb9fa0ac6d0c9501a24c50bf17f6e1971f4a13bb04d654c8c77c6103',
  unusedLongNamesSource: 'f55798c4f271f3f43f7197db1eba46fc7492657b4b63be4bfa52bc83209c6513',
  rangeSource: 'f72f08e5801884aee414f0906e74530941491718d54d33aaf67d4b23241b6f7a',
  deviceNColorantsSource: '7205a0bff76f9ec1de36ae5a045cef22f3137221d0d091790daf5d2618cfed7d',
  sharedFunctionArraysSource: 'd6e07c10d95937acabfcf9f41eea2eceedc3d086093fcb1da282f3ea8ce7188a',
  manyTintsSource: '020d9130f11f8d73ae8173dc0c5093d07d74c54c984ec82d1d3a53b101c9d546',
  cubicTintSource: '9f78c13335a2984d918d05b228691a23c26971ade9c51e7332ce31d20fe2d96b',
  sourceRgbProfile: '384b832de3412066743b52a75ee906b6fb9fb8d9e09e936fc2c43223815c6e0a',
  outputProfile: 'a54aeafff02b2673fecc2aa1d17e17f7dcd91fadf94b5be966a7b116da318f4d',
  compareSourceA: '08f9f98126954536708b6f04fc8c6d8237e120ab49899c1e1545ba984bb3b59f',
  compareSourceB: 'f7ab18264584e49c3b6998061b91e2776f0ac43f21eb6f878532fd9c05ca4573',
  compareSharedSourceA: 'c5efd6521f298073fccc552a7d59e4191ed1eeb020b82ce519e7801950886369',
  compareSharedSourceB: '3565855dae02056dc82e8c569616391c1c4acf327d3ae50f048cd8e3c16f15cc',
  compareAgainSourceA: 'caab83e6cea5b9004fc6c1536757c9ac09284bb1eb42fdeefc9220a476f8451d',
  compareAgainSourceB: '8201c988afc2a3b7d916dc3b17032e80f7ca6a8dd8ad418661fd7c5b10709b1f',
  comparePairedSourceA: 'a51ecd024f0236ba038b30d1e846ecaf18a3c8b7ea0e2165a5335311e0b26f23',
  comparePairedSourceB: '4d58b47bd6257347370c7238980bcfeaa69a5b2aef7658d019efd4956103f5d9',
  compareEditedSourceA: '4255b96fc82c124c535dd26ad9ddceed67aa3ac32a866b87e145c957a6e362c2',
  compareEditedSourceB: '93fb9d70ae57f20046c78d0da23a56365b96951a9e158179791c20ac55f073c8',
  compareSharedAfterEditSourceA: '105ea7080b15c51dc3ac5ec31ddf6c5cfe3b7ac2843c67b1fe64d83d8688e182',
  compareSharedAfterEditSourceB: '5d1d399eeae794489f31cba731e4ee5da009c0f4ce8c0f825aa2cfcc73b5ace9',
  compareEncodedSourceA: 'a42c8a616a662d66c4c283e7cc222eade2bfe8ba1cc96b9a66acba7685914c50',
  compareEncodedSourceB: 'ebdac799b74fe6aa63533d0c92a74b5940a6bc1ec7b8bbec23aac5873b3dca63',
  inlineSource: 'd4757a30f01bf14a6fbc5dc9fac85c3ec65a73733f91b651017bd75ccb33c958',
  graphicsStateOperandsSource: '73ee59024984bb9c6ee410b9ecda9440ec774d70ec27fd89e1da3ec9994db53a',
  glyphProcedureTextSource: '496b2bee2da37f169d950dad88c9700f826af5110d86fbd1999204b01108c00a',
  jpeg: '4c060bc2a78897bd1f68a98ee5bbd683c73df80e34ec4453a8e3124bbdf763f1',
  placeSource: 'f19045baab1042fe2d9381779e101d700f93765142979e73e82f30fbc46e4ba9',
  indirectContentsSource: '8285e8384e78e353f1e242a27d13bf20a163dc961df8275d12ef5a75c21e0228',
  pngRows: 'abd8690376e389eb5e1d5e334fa75779a82b543d435f47a4856870dd57ff73ef',
  recoverySource: '4fdba72f25a20b7cef8672debbcbc626707ea09ac8f7bcde412cee2a8ef5f0ac',
  recoverySharedSpansSource: '8c5dfc796187335a2d77b09c4c6442e0bc08f6ce3bcfb4ce24bf9373e8335d0b',
  sharedHybridSource: '175ca9e402c463b9aafb0ca0169b19e37e38d09ddcbcb0055090a67b1f323338',
  unusedTableSource: '0f11283c3ea64c8b55a1a996abc96d9a94f25cf8f6db13ee6dc1ad275b9ddb34',
  sharedCategoriesSource: 'ec8f4f8c95646320b4513202e883d19f7ba98ee4e45488560074abac14bbd1d1',
  conversionCategoriesSource: '142d3bcc8ee8c9c0cb0f64db63024a78de24b3be695452f56a12e874984e1d5f',
  xrefLengthSource: '45894e69bc9e85aa05b56c3ff8ca5c7e08c0bbee4a3aa98fa57d4a338210d335',
  longStringSource: '97659a6bac6736dbd0d45fee2df67c1b758734a2212d949e7ef448fe718eef97',
  heldLoadSource: 'd70a38d0ec9ebb569c54be675b10b83578cdcc9e9ae5b4525ccbc04ec09dfaa9',
  pollStringSource: '20730eb9b3ca0a5969929ecdb1e32b11747e58ed77f707c538b55f33083b9e45',
  targetSource: '3926102fd5ed56f55583b1a90580131cb1f81c364a2fe54d15f4d5227729e0c8',
  toleratedFormSource: '01fa70c064ec82123b73ed4348909bc631fde274c1880e25a097baf175652679',
  damagedBoxSource: 'f29b973395c614174f16faa738084c3bd4ec87e69b2e36de0e970f70af0235aa',
  ownResourcesSource: '85ca5487808e6e57ea44d3b4a178c2a9f2f6c824d3753699d3350bed8cdcb3de',
  imageSource: '133a931a2f7677cc96db52a2d7bea1ee78538682358bb2b71b1cc1873ae81702',
  rectangleFillSource: '0e56c7aaab62a1229afa84ec182be0ed707f5a0c58f123b085ad5ead0f866cec',
  curveFillSource: 'd862377c197224e1522861c43245be6caf869ef614b5073c4f1bd450eb19aa8d',
  tallCombFillSource: '07ac8e61f3b817d6636fb59f0c6cd990a002bd2de0a77cede4404f3f0ea92761',
  wideCombFillSource: '21d980ec1946bec1c3396c58eb3a1add348e4e43a6bb88c25ec3aaba81da9108',
  overlappingFillSource: 'a96d6b85a0be9785fc1a782a44c47bd46443fc75e60ea21aa6a7adba2563f1dd',
  rectangleClipsSource: '89c47f780f1476d65ab7bfab688782b4f402da6a527d88c3e7f084317fd31029',
  maskClipsSource: 'bff764b7061de874377ab14bbdfb407599c33ca134e62ae5ccbc3c3ed916ba8e',
  trueTypeProgram: '9ef62b0d7778ff83fd94f21253107bc9255ebd74a6617bbbffb2edc7f991f110',
  trueTypeTextSource: '7fd9997f2b80e13eb62affeb125ce93cc229b2e5bfae6ba8fd6385f63847361b',
  compositeGlyphSource: '063df079c1e6f3f703d209d94756c4d5de76aa3621f8447d10c31fa5420ff685',
  damagedGlyphsSource: '36ef961d4e8f8350b9abe4028fa0ecba66250360e89a261baf880d04a473289e',
  textClipSource: '49e15856c938fa8b266ac925c709beb175c5168450dfb08969e220cee123e83b',
  textClipReadAgainSource: 'f9b1c24fe168d8bb8e940f4bff325a987960306693e9ccf512eb7b5453c46b3d',
  longNameTextClipSource: '92a481eacb0c8e14976e95a8b5f3056fca77aa15af13f43ff004a163ce92acb4',
  untrackedFormsSource: 'f839008c925ecf0a69cd99f7955b2290572ffda4ea979bff87654bc6866b95f3',
  malformedCopyrightSource: '9e29a0136a681e981588c241301168f4885a7623963fa497ae8e941421e77302',
  sharedProfileSource: 'dc5a232b9c1b9780873d436471a50c6f41031ac19cd5fa2251fc8d75b23f047b',
  cffTextSource: 'fb432cdf53fc263d9852b3c6a918b6cd4bd5678caba6bfcc2348a1f0079772b4',
  providedFontSource: 'fae13bae3c4dbc39c03064181331309d9ab2faad6cab140f7c3a2b8f66c90294',
  providedSymbolProgram: 'daa0cfc0a5d7781b1ff1f0e4c579498418c7d1cec1856acb45a291a1ef2f4889',
  providedSymbolSource: 'a3be88251facc8f4778cb0c16dfc31a7a4fcaeb89dcce14636c9a3d6cac68622',
  tintSource: '09bacf40d6684c1a8d5912d1a1e00378d5529fd1b3829fab965e1fc60015a0ff',
  shadingSource: '0045f661863b7f6b88d0ff239b54b055fe553137e14d70b662a626c3128a6648',
  radialShadingSource: '618cf2ffdc3271fc02416ea997fc511a586100825f91dc777fa54be8e7bc7d54',
  functionShadingSource: 'c92c391c488e512e0b2593b60a9bc1575a649333bf1120f9c98c9797f64322ae',
  freeFormMeshSource: 'fd22233b1952d9ce2489e90453e5eae017bd1656af0ae2806cc79ea5f6b6b813',
  latticeMeshSource: '4f00fa7a9339ee191d4b4c13294692a596a4a8bb2e5fdc93b63fde8663409bc2',
  patchMeshSource: 'c171bb00da11514da5735a4f5e3d292bfad01ee8276e78b9a4f93ae9a717be0e',
  unequalPatchMeshSource: '678cee94b8b6b040a07a6ae789f68b222943b1d9159519f47601353b1237b336',
  repeatedMeshSource: 'f7c5a9bac0b0eeada8bb85de260b32e5e768698fc2917fff9abc20dc4187f88a',
  mismatchedShadingSource: 'dcfe6d6eec9fc6036875bce1c13fbf633d03634405d675f99a489f3bc0243272',
  shadingPatternSource: '07eacad0d1d72d5ea9295beea1a8ba9d841688f45e15f04f8657fc8b9106ce73',
  tilingPatternSource: '94364f10f42467f7ef7b22e6c1ca714f080de86edfaa9b3b331d60ffd06a2c31',
  tilingPatternReachSource: '0681649f9a6afdff50fa04a9c74798b79b40bcc80265e5e0acb088fe12b1c345',
  rowScannedFillStrokeSource: '5dadd25507fe414358bfe16ef80150a17ece9bf04c39dcce57becf44bf799fe8',
  rowScannedShadingSource: 'b6111174ecd20c18ca5576247a83e644cf1a9236f6044b2ec28fba5d2b92cc13',
  editedAnnotationsSource: '6c8adb713f1be467f0af65c18b38a49cfd5a784cc871549d1d365a7b4eeb937b',
  rowScannedTilingSource: '4a3f4a528c881a1f85db88cb50f86e69b2a19ae625bed52cb58574d3584d0937',
  rowScannedTextClipSource: 'f34952cc3371e9d81ddfde71909a1c304f411aaf82d56e710eaaffdded2b29b4',
  rowScannedMaskClipSource: 'ce81d2ba04f47c159a64bc2b6d0678efc125d85fa5cd3c01405619f4d4168986',
  repeatedShadingSource: 'd2893fcb33c5b9349dc95bc72b47d0c02477e687d1b73fe221d5301784b47387',
  heldShownStringSource: 'b15b646069069bb256abc8f8c4bcca2fe75a1f8cea2b66608d660067c37a021a',
  clipPathsGlyphsSource: '25d9b98e3bf952b68e7c736945f29fccd22f7af8e5e2c0f1898b6ab42b8c4259',
  clipPathsNodeSource: '5f49002782b08ab5eede526bf9d56c3068cd0b3d151d95feaa234e4260e4e02b',
  clipFontNameFillingSource: '55d7e5b9172b6b78daa144a37a86409f3df889dc79b3964daf51afb1ee7bbd42',
  clipFontNamePastSource: '9ae7acd7c518906e97ef515a5bf3701173d9e264b2ebbbaf4cdc7f4abfe3707b',
  clipFontStrings100Source: '372180b15c5ab6099ed93b4cbe7336ae4075d18305eaaace935ef4c0a05985f8',
  clipFontStrings101Source: '0ed76f8eefbc24a70ca45f1daa60932e578bf579f5af6623ec2844f2f5af86ba',
  strokeSource: '095ba1c078606ada91cb8c2510c1b0ac13932af15e8b7bce2aab8f331db029d0',
  roundJoinedStrokeSource: '5898880f1307a29111d20e3dfec5ebacd05fc040a4fb4795ab81798200a2e636',
  farRoundJoinSource: '706db414bf747c96f7a163ff42479f8e1ae7fa2d8fef12a8b20c4440e399545e',
  dashedStrokeSource: 'de7c402cd8f55289ee2b2eefa29354bc2f2bca9bb89ecfa48e0e074ec0b55252',
  thinStrokeSource: '603d124ba9fd2fcc0445910068c9b15865d69d5b34565ab735f7c1cc87dddad3',
  unevenThinStrokeSource: 'ffefd91ba1539ae092f47ba3e69844dc9e2fa463447e47978decc905d9f4dc7c',
  tightCurveStrokeSource: '539dde1160b79c779bc8f6e54b3df1a4b4a39a07b4a17ca2965018342a4bd6fd',
  curveStrokeSource: '18890874d22dda48e30001811b98013f35f53e8ce51ecb3514122270bbbe3f73',
  segmentLimitSource: '8ad4651634a3e68c0a47eb211c269955bdd5d365e5049b02c3247eadff54152b',
  flateRgbImageSource: '01ef11f8902c166a0e096ac4a9d864c794d610d1ffdae5ffa53da48cfb26ef26',
  reducedGrayImageSource: 'f49ccc7f2fa195f1b8f012a786a8f55dcf1b0ede3c869004e9522fe0495b44bb',
  reducedRowImageSource: 'e982591f47bd54501424f271654fd52cec43a2a853d0c1a97b1a0b88bab3ce91',
  oneBitImageSource: 'd017a581f52e6dcbe5542582c9e8023f4a77405433d32072d64e8f42aaeb85ac',
  predictorImageSource: '480662faef9a953cceecb8c40241b696fddfdc974d4d39e190728c0fb12a3846',
  tiffPredictorImageSource: 'b6e1ea5baa194e59a1635ae12aa13942af56114e4dc56c814843ecca8d51c592',
  predictorRowShapesSource: '6ba5e766e0cc6e99949aa564d5d8ed856b8cb424260d31db0f35cc7b62e857e8',
  cmykImageSource: 'd518671a4766f0f9508663a4ad8533da851553e094b7c7208f0497a75824db05',
  jpegScansSource: 'cbdcd438e931c5f7a8ff199d6001816e4559f5720a75e0ed553969cb65001e21',
  chainedJpegSource: '8deab366c2240ef75cb9686c1c0b84564e0eda40cbccc2532d748d341871080e',
  hexImageSource: 'db931ad21813feffd5de2df6dfecc54028ebef37301c443f88e618d37f58904c',
  streamedImageSource: '6fc512b36d782aceb61c5e6cc3f50f010829beb434361b60aade004f92008379',
  softMaskSource: 'b2b9d72d65dbdd9fce651695f09d0e26dea210d8b31491bd22daedb456a740cc',
  smallSoftMaskSource: 'ef524bf1a0c36860c88d73451537532cb60835acf385a3f857a2c19b0837c527',
  damagedSoftMaskSource: 'a3dfe97f05ab9f74f2e931b2016d11a0f1afc0ad746a10a8443fe8f0718a8e2e',
  damagedImageSoftMaskSource: 'e95fb0467a61bd6c1bbff2e2118b939c507a03a9b445cf535e01cf23e41712c2',
  undecodableSoftMaskSource: '8139cc9c46f8822ff52868769e6a1c26ae459732807095b6ef468d82adb02be8',
  rgbSoftMaskSource: '076af157efda919d43e23f5121a03e931a90c1d96994723c40988b28db5695cd',
  rgbSoftMaskEntriesSource: '2e7a43ae5420f28296c4a7fd66ebb0e89a3942e81115eae58b21f21eb7b90d2c',
  d1ColourImageSource: 'fa910bba35cd305a91334829130efc4a4e2db5f36c6f279cbf9e10683853f79a',
  cutJpegSource: '66a08917a9571cb8d986c4e3472bd54731e5f5d2abac8d34f0623fa727ddf99b',
  cutProgressiveJpegSource: 'c859ddb80b4b1cf8d7c9332433d47cf84855c0e319f2ba23a1ddd773f09d3216',
  colorTransformJpegSource: 'c5769c13217cc88d1233e356f755a3a679b36576ecc80df71d26bcf837c68d41',
  reducedSubsampledJpegSource: 'af2ea5858bf65f7693410a479cb1da42b3bee75c32aab2159e780d70d9104617',
  eighthJpegSoftMaskSource: '46571194b659994f786af28758d62bfe26de37f403576681875ed6070f4373b5',
  fullJpegSoftMaskSource: '7e1d9ad37c2e5da0de10e630973fbb15f6b2ea79e015152c84ba26b70ade9d6a',
  parentCycleSource: '76adb84e74090b268dedcaac918df33edf4bc682c8f916e50deafebbb8bf6ef9',
  appearanceStatesSource: 'ffe4f69f8b870b0d690a8dacf6154ad963b21b5aa7ea718b5b0e7fa4e856bfb2',
  keptParentsSource: '6e4a6973ad4106cfdc3b5c0b5add0af1bfdd67de20dc9cf794e34898e04837b9',
  parentChainSource: 'e4b2e18a99bc19e30cb997f9b3690012a032648c811061b2779db315b64ebc74',
  offPageImageArraysSource: '24dfe69d724d58cb72026ee0628d5ea51c6d334c96e4e7786e985f577338e1a6',
  offPageImageSource: 'afb051e1571c79e6cbc652900fc032b46367ad0291ade72fff4aa43a42418086',
  matteJpegSource: '90515d54bfe15f87b670adfc252a1c0fb29f0d1a5a3623b31f87a1131025fae4',
  clippedImageRowsSource: '47ec7be86c7511a6c7df010edbdb58f3ba906e5fc11c094ca4a928171464e350',
  reducedOneBitImageSource: 'e6d5a3397f476b8d0197fe9ac98a6953a975195579a8a64fd26fbe939ce6f7bf',
  reducedIndexedImageSource: 'c99cbaa9a133210b8d8fe43cad68704f3be815ba628232829649b6944f875572',
  stencilImageSource: '4dbec21cc712205b25a0cb6ef50de5010d10e443efab50736e2c75dec1522217',
  twiceDrawnImageSource: '99402e3a16a05a75f96ca2171fc8466c7ae962d1ab834854418066a175fec018',
  colourKeyImageSource: '5b60c0eeef83f08db1898bb3ba32c794de39b8d84324aa9b8e857386b8317191',
  deviceNImageSource: '9516128fc70692af0732b0d1d4b0a35fb38c6b84504a43dc0c5f97e7b9dc5164',
  damagedHexImageSource: '30097f3ec975b8c075a146857794115dd6cd7b66a0bdb0af04b19ca5375e7db0',
  damagedFlateImageSource: '69032793a754b10fa8e4f0ea6298b968199f17c8d1b5bdb164540ca11baac635',
  largeRowCacheSource: '06f6b89f08812cc1655b9d14c3eb06e980807648ad726f1cf76fb5250cbeeb1a',
  repeatedGlyphSource: '32ce73839a241b75071ebc97c7f21e04dffbf7817d145930dc79eb0c24ea5565',
  textClipGlyphsSource: 'a82d71fa1f71456c4b39b0fdc866370178313d0b4372bcbe68278dd7ac1647a1',
  textClipMaskSource: 'a1830c3e3dc38a537197ea6eda1cffca15962da673ac844ca21bdee3a3678ba2',
  textClipApproximatedSource: 'b2d282e59f33bdb5d26cba65bbf50d88e3d6f2dcf439c691cb97999c31deae15',
  failedShadingFunctionSource: '6363674dc626bd70b745accac786205873ed681fd464c65ac71ed3a1dd44a167',
  refusedShadingBuildSource: '4382e09d06bdf04d38e3c9e2261c2ea2a2b58176a6c110e9a32161c01f460fbc',
  clippedFillLimitSource: '00bcd93652b641f639b4edbe562bd975fb196ecb325359d163693f493cece139',
  clippedKnockoutSource: 'cd81dbaf7987c46a1c31994170a93a1251692f8b7e8c2af1ff3fced453bbf82f',
  shadingFunctionArraySource: '7cb2a5a5f7337908dbb864bfdb8e5ebcd0a95dfd6374fbd2ccdb758902dc67ee',
  sharedFontProgramSource: '0ae5063ab41ab0dd4bef025a638f0d78fcf363fb3f54aa051a6fa5605c3dc058',
  evictedFontProgramSource: 'f59347780744d5219d91c5f77066157e6a23974cfa33fd69aaf8e816647613b9',
  evictedClipProgramSource: '7c6622058290c07e64bf9c43bf62f2252dfddac5d899dda9b5779235458acab0',
  evictedClipProvided: 'cc6606869778be90bcb6d775ecc16e793f5ca70081392aa34173cb5175a50252',
  forwardedWarningsSource: '10ee8a1364a343451a64e1f2e4af957af72bd98f2630867a589b09ec5d694136',
  unreadableContentsItemSource: 'f69a8752140db10b309cbfbf6a236ce9f48239d4358165786b9b036f9a14a7c0',
  reloadedFontSource: '1c7228f4afdbddbaf5e0b1e49d1b52ec50b77c597af1ed18c9bcb2772422b9d4',
  reloadedProgramSource: '7d7aa95cf94e555dd7b27606e549272edb65ee459d5af7b3171ac108522733e9',
  heldProgramSource: '3f000ec7d1121777c26175f8f32fcd60a6ed20991cf6a58fcbfba7f35b4dc2cb',
  heldCidToGidSource: '6e014963b3e62a714dc500d40fe438c5883f756b065e747835fad994170156f3',
  heldCidToGidWidthsSource: 'db1bf68550ef4b9beee6592ac58c0eb366c7f98c9445e5cd524d54b2815c1582',
  heldTintSource: 'fc296cf82cddea8e3c169367688b94c8e7644ff90d2b151a32ddefb9606b6204',
  droppedTextSource: '975497f84ab950be02acac9aaed965bdf22462e4308d54d773de02db2b34855c',
  restoredFontsSource: '022fba260031fda18fc70fe3526c7f123e6e9424bdd1de9a88a4c0c69c487ceb',
  sharedActualTextSource: 'bb788fa93a2882b84499dfcfdb770486117a1bfdef42f405e008604aac026115',
  smallTextSource: '3d793fdbde0e98fe067ec2f9121072e2d1c81336b64bdebe5a5a851489a85d91',
  pageEdgeClipSource: '932f56907d71b25d4604d41c586427d0620d418f67ba9b7b80ce70e7c4b92b9f',
  capHeightSource: '32fb6800137930e551088c47c4c7f4f934eeb70e0e4a65f4807c82b539856912',
  sharedCMapProblemsSource: '9baac4661fa5dda8e69fabc915473ce2f6c434508595d8eebd763b962702e141',
  restoredNumberSource: '5d97d528d5f46c833d36fdef4b4175c20345d4d76f29b48955b4d003da5e3e61',
  reusedTagsSource: '2e6b2632affadacd59f6b53827305ac8b4494ebcbd9f7ca8027fd5b1ff0c4eac',
  editedFontSource: 'a76415e9fcf74ab3b77525b572e4cd693b4e57b61f128be6e769d28ed30b1be1',
  recordAfterEditSource: '0be23c7a50f09d0d467727693740e2418651920dbc518b1bc6a1bc9e72d3b8e7',
  reusedRecordEditedSource: '6937602126f4c36f7f4558aedcac27de3e6b288ae77acfcb8acb1ba8eb1b7a29',
  editLogSource: '4d25ff0abbf9ef25af00d1e584cb5d8556e5f6511089ca94daa698eed4473eeb',
  directFontValuesSource: '6880a35988849ec11f8a6b93fc69061fcfec7d376788c89db775ce3d1dc12972',
  readRangeGapSource: '173d7faec45e5a0fbcc73e0c71470354356cc63fb3bf0e1e4747b04350545fda',
  pastBoundPadSource: '33c2f1e2e80365f0a7bc630d96c7a5976acc4e94b19dc817a427d9351c4dfb31',
  pastBoundFormSource: '2a9fc84b97393046ea1597c9d4ac3e03bc4596c5d6d87dd46830112f029b667a',
  addedPastListedSource: '8a89b2f968becffe3859bde32862caa9a259ee87fb0acf991e7383ca91bf8a14',
  droppedRecordsSource: '9144ba39279a2d50d991e15614a4d58a246349880cf2783e7167474b592307b6',
  forgottenRecordSource: 'ce4aa40a0bc67cba418678421d72fe7b32fd5c5ddd32f769b52f3090d1db8489',
  directFontFormSource: '246bb9a53b4d02fef62719973f72eb34a1a5d0da86249a43ddde62ca4addbddb',
  unsharedNamesSource: 'b935ba6bceb37cb4d2d54c83247833512803255813755d7376daf57d2b556643',
  writtenFontFormSource: 'dbfe6952025368db76b352aa68e254740b2ae0cf5b9ad5ff94eadbb4e5427fe9',
  incomparableFontSource: '7db9ff2bbcdaf01fc3903aca34c6c39d7ff6d87c3b30e53e4db7f7e9564671d7',
  keptChainsSource: 'eede5760d947d915da0aa09d366690c8f7b04fc98ab58509a46e277c2dc6f8d7',
  chargedChainSource: 'cfd245b66bff8472344e869ae929c64576dbee454bd3da149c42351d1a7e8284',
  inheritedTintSource: '98083e5ed6cdeb441855531a3da89ef9b6b6f090b88193f58bfa40034af4cc4f',
  unplacedFormsSource: '854cd1a7a6a67bb426b0282c3f8704d9fb22d9e6bc0141ea7ca34e8d808e0fc7',
  keptFontEntriesSource: 'e63f7f225c9ef6ffed6bebec4291d346a337f0c23b94c47adc7f9488f39fcc8d',
  cidWidthsSource: 'f7826f7265678b6b7a469cc3b707e940dd2d2ba5abcee3c7008ec3f554bf743d',
  useCMapChainSource: '26b30901ac29eed565789c65316c29690ab008cb77c0f01950e08a766c6b271b',
  sharedFontValuesSource: '6dea46ef84fe49a27a6782c212e313d34241656583c77e0e6e82a9831e6123d4',
  editedCharProcsSource: '13f0eadbf219c67c19ac87dabffb58f5b7eef6ac4220b2a7926d313142726a80',
  largeCidWidthsSource: '8b60daca41be0b15c385bec450dee388454954cd679a14734d6fa484593cb746',
  largeCidVerticalMetricsSource: '9a0413da156a29e3bf60f663a9ed7c00defd683c4fee4fdbf31567d4042ad564',
  largeCollectionCidSource: '66ebb6c3d9967b8fc6c38521eab4bf80f42d765e5db3fe0fe4d525e49a95b064',
  predefinedOrderingSource: '5722ab5a8e96bc0dd7c28d54cddb4d05705685a22e21c9f94fdc56bf9455847b',
  longFilterNameSource: 'b909b117a8dbdf2fd7688c94ae0a725fd26b4d79e632cadfc14251955085c21e',
  rowCacheMissesSource: 'b66fc483b4b60fde3d7a943ce0839e9ea67dd833a76fa2cc111583be1d00e78d',
  nonNumberDecodeSource: 'fb565e8b3e7cd5f52f1cd6145e13ba145fd7a84a9c950cccdd7fd897e47cabfd',
  nonNameFilterSource: '2a2150319d88b45581d674dd77fc6dbe02023e531a05f394b93b64ad23de76be',
  nullDecodeParmsSource: '0344794d50b69b532afea3eeaba728e4852c972890412fe05414778681309992',
  uncoveredImageSource: '88e9d4eace5be66f789479d55233f8205e52dffb04fbcc91e1952cb9ae19337b',
  tintTransformBuildsSource: '86cde3488089d3ec77e4a4852e67b9378c2d2baa07988ae0911e7e11004617ea',
  groupBufferSource: '672b40e2efaaac92f77d037d06db9a37d3727bb094e3c44dccbb777b76644272',
  blendPaintSource: '0ebada0fe8eaa8327d52c8ab13ceb0dbe2ec04ab5c04a1e63a3b0c05d08e56c0',
  blendGroupSource: '79c778201b9608865edb716563c524747a624d229f07cdd77096e19677e02ecd',
  isolatedGroupSource: '0583909563288df099fdcdcdcb8b9a15c6e48c6a27c8d9e4550f362d21e20b10',
  nonIsolatedBackdropSource: '5638b6c5d400b4a63805f1f441c840f9a26c6b89f7f6047c71fd4b61a3d1a341',
  blendedBackdropGroupSource: 'c587257996451f6358953fbfb2f9ab88e6b1da8d8453636e16f7579ce5722514',
  maskedGroupSource: '5e5b431d245fb9d7fbd8910d8daf15185bdac894249373f85ea5bc40490d2a39',
  alphaMaskSource: '3925c949e6fa0595778861605f86e1ac8f3116a54efe48b05d1917672abd4453',
  printUsageApplicationSource: '8b38bb89831ea357dd44e2cadf8671d23dcabc3aae3909f57b8b4ac2477f4dee',
  maskedKnockoutSource: 'c6946d1c514be283c4e4519fc877eaf8a4c863e05da841572752f4923e4ec913',
  emptyMaskSource: 'd3db0345fb007873b10c58f21a0a24df5518ad7600efb4b1e2f58291be9c02b6',
  luminosityMaskSource: 'a1636099ddaf5014276af4f16e09606ac92adaa3e374887651191fbe158d3a6e',
  iccLuminosityMaskSource: 'fdcb436c582649110639ea15360f34a1b77c987f48498a8b39efad8487a41828',
  transferFunctionSource: '24278d5faf54030e070d0696e7886fb1d51ea00369d2b04390e40843348a4a2a',
  failedTransferSource: '6952a9aff273bcde9978b1d308c2eb80a93b20c32bebfbedbd0866f2fcf8a7b7',
  stackLimitTransferSource: '7b9518a3d3829dc18cab0dd3b39883fb882a6ab49acebb4c3a29da66dcbce69a',
  directTransferSource: 'e76f12e5bc421864e2c0beb0b80d08e8b64c5933350cfc2268dffcec122f894d',
  keptFailedTransferSource: '752571acc94317bb9b8a33888759db0ea4431dd5758f42a63f0b8f90ab4c3d48',
  directTransferPastBytesSource: '06c2f49432f47b434a85e9971c722ab0d30a50c16a01024dfb32dcf8d39dfd47',
  transferPastBytesSource: '7afcbcc7f886ba1d8efceb4b30b9b9234bf578992b7ed6c0105615fd7f3fabe7',
  directTransferPastBuildSource: '9bd6c1a3249a97b8b6486befbe7fcc921ad5db326dd64de4e07c317b90e503e8',
  lostMaskSource: '8ca761275d5b73cb0cf4b8278618591b47ea85b367f8de57d903289d37732052',
  emptyGroupSource: 'c9275a81217b89bf839f6068f375a8df3c48d4e18889437fe2b8ab9aaa71a7e5',
  stitchedTransferSource: '1e56fe5fa834385e2144bc597fee4333d6c128990cd2e1ca5cf5eee399d68dbf',
  filteredTransferSource: 'ee6e774827d983907d2564c3e4bb943545a9036d45c7482f5817f50c040a2af2',
  refusedDirectTransferSource: 'fa852a1afa181d268a6454187b314fbabae1886599bd568483dd84ef8f3fbecf',
  defaultGrayMaskSource: 'ae403072921321738c04c3483975b845b41f29a09cdec32c1b2b2d652d3d9aa4',
  d1MaskUnionSource: 'f5bf0d2d890e83e446dea9badeb477d360e35b38b38079a91c7ab15720be3d50',
  maskPageSideSource: '6c1b582c311f570948d5978d5dc553584a214e0584d72841271b4fd3408969cd',
  maskImageOffPageSource: '76ffcdf4f3b1b395d2944b874a5b9251a77859a5c9ebfd25252ed62b692f1c66',
  maskImageInBufferSource: '7058fbcfa6b494265fdf3c54141955e313d1d181f76c708a5880680d8ab401fa',
  maskThinRowSource: '893c2dd2c568a11fb24cfa9f7e36f8cae586bcb31e4a60ec3899483bc9a82ebf',
  maskKnockoutSideSource: 'f56469fd5a9c01739f7c50c015df3834ab6de8dfdae775b2d768635d5eb76976',
  profileGroupsSource: 'e412202c5ae91507e0d3ca60c9673ea62ed0016593f07a6ffc8061aa22d29f6d',
  reparsedColorantSource: 'c589698e4c8653e3f92792cf8099a8fcdfcbe18c8e5f9780612ae8cb54f0ee24',
  parentFieldEditSource: '6a96ea2ebf8e584c562904dec60c32e2fde358156b2da8c2c0b8e2e69d78ad3b',
  providerAskedAgainSource: '4082f1570bcc4837db23c33bab92d729b91413680e5059d8152a72ecb7fcb007',
  providerEmbedsProgramSource: '3c0537dd2a880dc77d476ea20acfaf07f78f824cbe3043f120fab2fee4a36a65',
  defaultSpaceNameFormsSource: 'deb8ab8942c71dd5f627ccb521dbcf19f572f0be032bb650b88b5ae7ec1d8a71',
  cachedSpaceDepthSource: '8295e40288029e973cec2a25d896dc87bf0225abd2948809eaaccecf12fbf3a3',
  keptProfileIndexedSource: 'bc8feac59ba1cd2eec79ab2d6d2a5b76d3df4ceafccd7c066afe68ed2f31c47e',
  keptAfterBuildDropSource: 'd121d9c8f7a170a16105e05dbd13b43244d5dbf59f90ac0fdb1694d25fa19258',
  keptOverDroppedBaseSource: 'c8c83ff8e142155cdcaf49678e97ae984d42034c2bc2fe26828520e6374171c3',
  tintBuildRoutesSource: '6fd70ca1ad965fe7fcd9bd7ff806bd0bea4d1ce2b2adf4a255c8dd84c4e5cb8e',
  refusedReparsedSource: '887a19ffcb78fa4a0f85973524779a546d668a5a86b8f1e5ab15b27393195dc5',
  refusedReparsedShadingSource: 'a0749d4fa9e16d09879277f398ae41a571ee6fb407f36f1f1a277289d7b10e2e',
  keptGraphicsStatesSource: '112f9f2cce9f8b2a30a0bfaed13d3d5b45fe3ef082f2b0370f66687cfb0b453c',
  pagedStreamSource: '69f598d370e0135c96e8e07232fb0650da75b266e15675c47c8b40b7aa0475cc',
  pagedFilteredSource: 'a36ab79a0a0bb9dd789fb0cb3f3709ce4041f45770c67f61caa87b0b446036c9',
  pagedJpegSource: '99e82221d842ba9d1d9397802fe25f6ce1d5a1873a0e94462c0d3020b4d8532a',
  pagedContentSource: '66216b9fc713ee9389406e585e4f833c1f1add715724ce1dd98da80202c011c6',
  refusedReadSource: 'c5768cd04e70c57973b7df6e2b50edc702a29e38eb3d1348f25fb36f62a532d0',
  spareStreamSource: 'f85eb11defbb71b6d39a37fe8b1b3ac5305a978a10c67e9955834c41e5a4eb36',
  pagedParseSource: '727757d825b69c92927df77ef2bc56adf57623440bdef92c15217e9f83610d75',
  pagedLongParseSource: 'c8c1b4884aa09bb95f9ee7925877134a70b7cbec55f1a94cc43176a899754a5c',
  pagedContentStringSource: 'c4b2c351913f24e553d828c7640dff9bb71ec73c513fd95f80d07e02d7cfcd6c',
  indirectVersionSource: '7a93c375af435263d6d49ed043d76b5fd7dbbbb39473b6170ce90584b5632f49',
  optionalContentSource: 'ce3c414518cf95f668c9d4648c2ab7f61ec77be8e6b8d71a15be983eccbeb5f7',
  optionalContentPagesSource: '91741fbbfc93253d5e7d4243b36e594455f4133eb6a7fc97e7bb19bee63494d7',
  pageProfileSource: 'c028ebac8bbb4ee67800dae2f7cd3df60d06c2e8f62fc24559a8c3d3a6a2c69a',
  sharedColorSpaceSource: 'ffcfc844284b9122b846586b0ca28f3298ef9b9b43cb6b76304397ac8cf0b9b2',
  selfPlacementVersionSource: '1ff5a168df2035ba3e9e506ef7db2d6dcfa1b14e07b783d4ef5949905d354e52',
  selfPlacementPdfDocSource: '49a3b86d4598e5bd98d6815cec741e56a98f9c2f94b4b2091774781ff782deb1',
  mergeAllSource: 'e4bc5060bd94cab5ece7910b9b2c4f23da0ad580bab9aaf353e32b968682c944',
  selectionSingleSource: '6cd28d5fab10c954ba93c987054718516dc0753a9dd01abfd8dc17797e24e07c',
  selectionStreamsSource: '46dc657cb82330fe053360c4023bbe269e5572fc1418c515fa6139d6e03f2907',
  selectionFormSource: '05ed3bd3387a57f1a035f3f1b787261886101e4f88a8d2abfd0fef20532b2343',
  selectionMembershipSource: '686b1897c7e325abdbf87a25a57777b9747aca984c171d40c7430c95982fbd1c',
  selectionFontChainSource: 'd15b80ca4425d2d1a58e01643a89b072236db57a60a69123d8a0b81726d88983',
  selectionDeepFontChainSource: 'fc87ad46b0b2b79da723b7ed656e7971b051b2d7b383427a401a737a07ae6ea0',
  selectionSharedStateSource: '54b8e3740ae0990e6ccb7c4dc56d585fdd73280874544371076a15f0f2c2ebba',
  selectionSharedCategoriesSource: 'a60672246f320c2cf0762d45f0785f063e12e3441156f74f951655bcb0dd9acf',
  selectionAlternatesSource: '37dc537eb32e52bdb25460c36759f44b22ce612ac8fe7f8163223fd1df2588cb',
  sharedPlacementSource: '91f9924a636eaaf341129cd46e47cd0583d477e0f412b048c9ace5eefb38baf9',
  sharedApplicationsSource: '2cca7a9891106c4803164fcf14aba279cd218b0456849757ff9b61e7023caff1',
  clipGroupsSource: '651d692c6786d3af6176994f5b6ed005e3243a7031bdebc624e33a80cc64ee88',
  lostTextClipSource: 'd6da984ec9ac9a73ba727cdf7e6b6d67b1fccbaedc4d8fe4fc919774c9469b3d',
  imageDefaultsSource: '735e0e0aee560573e1fc6da9ec9827e58af01a52230a59ed0f4d39f251424d79',
  paintGroupsSource: '2faed7479db7eb822dd93e3601a3be0a0281310b5dc97599a2f6ee4d8a9c9b1a',
  overprintSource: '5121d5d616ce19e44b95053800d225d623ec9937c06c79d3366882e85074b2b9',
  shadingOverprintSource: '15047ebaa543ae32cd57d57cbbca651d58b8af09d1906043c79edc3fc2fb1d49',
  nonFiniteOutlineSource: '8ec8b8a794fe055242189938f062795b921773db1b970293671144f14eed80c2',
  postNamedGlyphSource: '5941f8237fc1494a2233deefd500fac5704a97abed7b5798919c8d2d0f87a679',
};

// A one-page PDF: catalog 1, page tree 2, page 3 with content stream 4, then `objects`.
const onePage = (
  resources: string,
  content: string,
  objects: ReadonlyArray<TestObject>,
  xref: 'classic' | 'stream' = 'classic',
  members: ReadonlyArray<TestObject> = [],
) =>
  buildPdf([
    {
      xref,
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<<${resources}>>/Contents 4 0 R>>` },
        { number: 4, body: streamBody('', content) },
        ...objects,
      ],
      objectStreams: members.length === 0 ? [] : [{ number: 90, members }],
    },
  ]).bytes;

const categorySpot = (name: string): string => `[/Separation/${name}/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 1 0 0]/N 1>>]`;
const categoryResources = (spaces: number): string => `/Font 20 0 R/XObject 21 0 R/ColorSpace ${String(spaces)} 0 R/ExtGState<</M 23 0 R>>`;
const categoryPage = (resources: string, annotation: number): string =>
  `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources ${resources}/Contents 4 0 R/Annots[${String(annotation)} 0 R]>>`;

// A page whose functions and meshes conversion samples and refines: a DeviceN space of two colorants in a calculator function, an axial shading in a stitching function that names one step twice, a Coons patch in DeviceRGB whose first side bulges, a triangle in calibrated gray and, in a luminosity mask, an axial shading in the calculator function of a stitching function.
const conversionFunctionsSource = (): Uint8Array<ArrayBuffer> => {
  const patch = [0, 100, 100, 60, 133, 60, 166, 100, 199, 133, 199, 166, 199, 199, 199, 199, 166, 199, 133, 199, 100, 166, 100, 133, 100];
  const colors = [255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255];
  const stitching = '<</FunctionType 3/Domain[0 1]/Functions[7 0 R 7 0 R]/Bounds[.5]/Encode[0 1 1 0]>>';
  const mesh = '/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 255 0 255 0 1';
  const group = '/Type/XObject/Subtype/Form/BBox[0 0 200 200]/Group<</S/Transparency/CS/DeviceRGB>>/Resources<</Shading<</S 6 0 R>>>>';
  const axial = `<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 200 0]/Function ${stitching}>>`;
  return onePage(
    '/ColorSpace<</N[/DeviceN[/A/B]/DeviceRGB 5 0 R]>>/Shading<</S 6 0 R/P 8 0 R/G 9 0 R>>/ExtGState<</M<</SMask<</S/Luminosity/G 10 0 R>>>>>>',
    '/N cs .5 .5 scn 0 0 10 10 re f /S sh /P sh /G sh /M gs 0 0 10 10 re f',
    [
      { number: 5, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1]', '{ 2 copy mul }') },
      { number: 6, body: axial },
      { number: 7, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1 0 1 0 1]', '{ .3 lt { 1 .5 0 } { 0 .5 1 } ifelse }') },
      { number: 8, body: streamBody(`/ShadingType 6/ColorSpace/DeviceRGB${mesh} 0 1 0 1]`, String.fromCodePoint(...patch, ...colors)) },
      {
        number: 9,
        body: streamBody(
          `/ShadingType 4/ColorSpace[/CalGray<</WhitePoint[0.9505 1 1.089]>>]${mesh}]`,
          String.fromCodePoint(0, 0, 0, 0, 0, 200, 0, 128, 0, 0, 200, 255),
        ),
      },
      { number: 10, body: streamBody(group, '/S sh') },
    ],
  );
};

// Coons patches in one colour, each given by its twelve points, in coordinates of 0 to 1 that cm scales to the page.
const patchMeshPage = (patches: ReadonlyArray<ReadonlyArray<number>>): Uint8Array<ArrayBuffer> => {
  const colors = Array.from({ length: 12 }, () => 255);
  const mesh = '/ShadingType 6/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 1 0 1 0 1 0 1 0 1]';
  return onePage('/Shading<</S 5 0 R>>', '100 0 0 100 0 0 cm /S sh', [
    { number: 5, body: streamBody(mesh, String.fromCodePoint(...patches.flatMap(points => [0, ...points, ...colors]))) },
  ]);
};

// A patch whose first side bulges.
const smallMeshSource = (): Uint8Array<ArrayBuffer> =>
  patchMeshPage([[100, 100, 10, 133, 10, 166, 100, 199, 133, 199, 166, 199, 199, 199, 199, 166, 199, 133, 199, 100, 166, 100, 133, 100]]);

// A patch whose four sides are an S and one with straight sides and an inward corner.
const returningMeshSource = (): Uint8Array<ArrayBuffer> =>
  patchMeshPage([
    [26, 77, 52, 111, 0, 145, 26, 179, 94, 255, 162, 103, 230, 179, 210, 145, 250, 111, 230, 77, 162, 1, 94, 153],
    [0, 0, 0, 80, 0, 160, 0, 240, 26, 184, 52, 128, 78, 72, 132, 48, 186, 24, 240, 0, 160, 0, 80, 0],
  ]);

// A page and a form with a DefaultRGB of its own whose Resources name one Shading and one Pattern category, which name one shading, so that the form is given copies of it and of its pattern.
const defaultShadingsSource = (): Uint8Array<ArrayBuffer> => {
  const categories = '/Shading 6 0 R/Pattern 7 0 R';
  const paint = '/S sh /Pattern cs /P scn 0 0 10 10 re f';
  const defaults = '/ColorSpace<</DefaultRGB[/CalRGB<</WhitePoint[0.9505 1 1.089]/Gamma[1.8 1.8 1.8]>>]>>';
  return onePage(`${categories}/XObject<</Fm 5 0 R>>`, `${paint} /Fm Do`, [
    { number: 5, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<<${categories}${defaults}>>`, paint) },
    { number: 6, body: '<</S 8 0 R>>' },
    { number: 7, body: '<</P<</PatternType 2/Shading 8 0 R>>>>' },
    {
      number: 8,
      body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 100 0]/Function<</FunctionType 2/Domain[0 1]/C0[1 .5 0]/C1[0 .5 1]/N 1>>>>',
    },
  ]);
};

// A page and a form with a DefaultRGB of its own that name one shading in a DeviceN space over DeviceCMYK, whose Colorants describe each of its three inks over DeviceRGB, so that the form is given a copy for them alone.
const shadingColorantsSource = (): Uint8Array<ArrayBuffer> => {
  const inks = ['Dark', 'Mid', 'Light'];
  const colorants = inks.map(
    (ink, index) => `/${ink}[/Separation/${ink}/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[.${String(index + 2)} .5 .8]/N 1>>]`,
  );
  const tint = `<</FunctionType 4/Domain[0 1 0 1 0 1]/Range[0 1 0 1 0 1 0 1]/Length 5>>stream\n{ 0 }\nendstream`;
  const defaults = '/ColorSpace<</DefaultRGB[/CalRGB<</WhitePoint[0.9505 1 1.089]/Gamma[1.8 1.8 1.8]>>]>>';
  return onePage('/Shading<</S 6 0 R>>/XObject<</Fm 5 0 R>>', '/S sh /Fm Do', [
    { number: 5, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<</Shading<</S 6 0 R>>${defaults}>>`, '/S sh') },
    {
      number: 6,
      body: `<</ShadingType 2/ColorSpace[/DeviceN[/${inks.join('/')}]/DeviceCMYK 7 0 R<</Colorants<<${colorants.join('')}>>>>]/Coords[0 0 100 0]/Function<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 .5 0]/N 1>>>>`,
    },
    { number: 7, body: tint },
  ]);
};

// A page under a luminosity mask whose group in a CalRGB space draws an image of four pixels in it, two alike in a row, which becomes gray by its colorimetry.
const calibratedMaskSource = (): Uint8Array<ArrayBuffer> => {
  const space = '[/CalRGB<</WhitePoint[0.9505 1 1.089]/Gamma[1.8 1.8 1.8]>>]';
  return onePage('/ExtGState<</M<</SMask<</S/Luminosity/G 5 0 R>>>>>>', '/M gs 0 0 10 10 re f', [
    {
      number: 5,
      body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 9 9]/Group<</S/Transparency/CS ${space}>>/Resources<</XObject<</Im 6 0 R>>>>`, '/Im Do'),
    },
    { number: 6, body: streamBody(`/Type/XObject/Subtype/Image/Width 4/Height 1/BitsPerComponent 8/ColorSpace ${space}`, 'abcabcdefabc') },
  ]);
};

// A page and a form whose Resources name one Shading and one Pattern category, which hold a shading directly and in a shading pattern, both of one function.
const sharedShadingsSource = (): Uint8Array<ArrayBuffer> => {
  const shading = '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 100 0]/Function 8 0 R>>';
  const categories = '/Shading 6 0 R/Pattern 7 0 R';
  const paint = '/S sh /Pattern cs /P scn 0 0 10 10 re f';
  return onePage(`${categories}/XObject<</Fm 5 0 R>>`, `${paint} /Fm Do`, [
    { number: 5, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<<${categories}>>`, paint) },
    { number: 6, body: `<</S ${shading}>>` },
    { number: 7, body: `<</P<</PatternType 2/Shading ${shading}>>>>` },
    { number: 8, body: '<</FunctionType 2/Domain[0 1]/C0[1 .5 0]/C1[0 .5 1]/N 1>>' },
  ]);
};

// Three pages, two that name one Resources object and one whose own Resources name the same font and XObject categories beside colour spaces of its own, each with an annotation, two of which name one appearance subdictionary. Their graphics state sets a luminosity mask whose group draws an RGB image, whose soft mask has the entries `softMask`, and a form that draws it again.
const sharedPagesSource = (softMask = ''): Uint8Array<ArrayBuffer> => {
  const form = '/Type/XObject/Subtype/Form/BBox[0 0 100 100]';
  const image = '/Type/XObject/Subtype/Image/Width 3/Height 2/BitsPerComponent 8';
  const stamp = '<</Type/Annot/Subtype/Stamp/Rect[0 0 10 10]/F 4/AS/On/AP<</N 12 0 R>>>>';
  return buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 5 0 R 6 0 R]/Count 3>>' },
        { number: 3, body: categoryPage('14 0 R', 7) },
        { number: 4, body: streamBody('', '/M gs /S0 cs 0.5 scn 0 0 50 50 re f /Im Do') },
        { number: 5, body: categoryPage('14 0 R', 8) },
        { number: 6, body: categoryPage(`<<${categoryResources(26)}>>`, 9) },
        { number: 7, body: stamp },
        { number: 8, body: stamp },
        { number: 9, body: '<</Type/Annot/Subtype/Stamp/Rect[0 0 10 10]/F 4/AP<</N 13 0 R>>>>' },
        { number: 12, body: '<</Off 13 0 R/On 13 0 R>>' },
        { number: 13, body: streamBody(`${form}/Resources<</Font 20 0 R>>`, '1 0 0 rg 0 0 5 5 re f') },
        { number: 14, body: `<<${categoryResources(22)}>>` },
        { number: 20, body: '<</F0 30 0 R/F1 31 0 R>>' },
        { number: 21, body: '<</Im 32 0 R>>' },
        { number: 22, body: `<</S0 ${categorySpot('A')}/S1 ${categorySpot('B')}/S2 ${categorySpot('C')}>>` },
        { number: 23, body: '<</Type/ExtGState/SMask<</Type/Mask/S/Luminosity/G 24 0 R>>>>' },
        {
          number: 24,
          body: streamBody(
            `${form}/Group<</S/Transparency/CS/DeviceRGB>>/Resources<</XObject<</Im 32 0 R/Fm 25 0 R>>>>`,
            '1 0.5 0 rg 0 0 50 50 re f /Im Do /Fm Do',
          ),
        },
        { number: 25, body: streamBody(`${form}/Resources<</XObject<</Im 32 0 R>>>>`, 'q 50 0 0 50 0 0 cm /Im Do Q') },
        { number: 26, body: `<</S0 ${categorySpot('A')}>>` },
        { number: 30, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
        { number: 31, body: '<</Type/Font/Subtype/Type1/BaseFont/Courier>>' },
        {
          number: 32,
          body: flate(
            `${image}/ColorSpace/DeviceRGB/SMask 33 0 R`,
            Uint8Array.from({ length: 18 }, (_, index) => index * 14),
          ),
        },
        { number: 33, body: flate(`${image}/ColorSpace/DeviceGray${softMask}`, Uint8Array.of(0, 50, 100, 150, 200, 250)) },
      ],
    },
  ]).bytes;
};

// A page whose content holds an LZW inline image, which decides the PDF/X-4 LZW rule before the rule reads forms or appearances, beside 20 annotations, reachable from the page's resources, whose appearances are one indirect dictionary.
const inlineLzwAppearancesSource = () =>
  onePage('/Private 6 0 R', 'BI /W 1 /H 1 /BPC 8 /CS /G /F /LZW ID\nX\nEI', [
    { number: 6, body: `[${Array.from({ length: 20 }, (_, index) => `${String(10 + index)} 0 R`).join(' ')}]` },
    { number: 7, body: '<</N 8 0 R/D<</On 8 0 R/Off 8 0 R>>>>' },
    { number: 8, body: streamBody(`/BBox[0 0 1 1]/Extra[${'1 '.repeat(500)}]`, 'q Q') },
    ...Array.from({ length: 20 }, (_, index) => ({ number: 10 + index, body: '<</Type/Annot/Subtype/Square/Rect[0 0 1 1]/AP 7 0 R>>' })),
  ]);

// Object 7 is the appearances of three annotations, the appearance states of three more and the glyphs of three Type 3 fonts, and no stream it names holds an inline image, so the PDF/X-4 LZW rule reads all of them.
const sharedAppearancesSource = () =>
  onePage('/Private 6 0 R', 'q Q', [
    { number: 6, body: `[${Array.from({ length: 9 }, (_, index) => `${String(10 + index)} 0 R`).join(' ')}]` },
    { number: 7, body: '<</N 8 0 R/On 9 0 R>>' },
    { number: 8, body: streamBody('/BBox[0 0 1 1]', 'q Q') },
    { number: 9, body: streamBody('/BBox[0 0 1 1]', 'q Q q Q') },
    ...Array.from({ length: 9 }, (_, index) => ({
      number: 10 + index,
      body: ['<</Subtype/Square/AP 7 0 R>>', '<</Subtype/Square/AP<</N 7 0 R>>>>', '<</Subtype/Type3/CharProcs 7 0 R>>'][index % 3] ?? '',
    })),
  ]);

// Two opaque pages that share one Annots array of three annotations, whose appearances are one dictionary of two states, both one form of the given entries. The first page's content selects a state with two blend modes twice.
const sharedAnnotsSource = (form: string) =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2/MediaBox[0 0 9 9]/Resources<</ExtGState<</GS 9 0 R>>>>>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/TrimBox[0 0 9 9]/Annots 5 0 R/Contents 8 0 R>>' },
        { number: 4, body: '<</Type/Page/Parent 2 0 R/TrimBox[0 0 9 9]/Annots 5 0 R>>' },
        { number: 5, body: '[6 0 R 6 0 R 6 0 R]' },
        { number: 6, body: '<</Type/Annot/Subtype/Stamp/Rect[0 0 1 1]/AP<</N<</On 7 0 R/Off 7 0 R>>>>>>' },
        { number: 7, body: streamBody(`/Subtype/Form/BBox[0 0 1 1]${form}`, '0 0 1 1 re f') },
        { number: 8, body: streamBody('', '/GS gs /GS gs') },
        { number: 9, body: '<</BM[/Normal/Compatible]>>' },
      ],
    },
  ]).bytes;

// A PDF 2.0 file whose Info and outline name one string marked as UTF-8, and one of whose fields has options in an array of its own and a text stream as its value, both marked as UTF-8.
const utf8TextSource = () =>
  buildPdf(
    [
      {
        xref: 'classic',
        trailer: '/Root 1 0 R/Info 5 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R/Outlines 4 0 R/AcroForm<</Fields[8 0 R]>>>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 9 9]/Resources<<>>>>' },
          { number: 4, body: '<</First 7 0 R/Last 7 0 R/Count 1>>' },
          { number: 5, body: '<</Title 6 0 R/Author<EFBBBFE38182>>>' },
          { number: 6, body: '<EFBBBFE38182>' },
          { number: 7, body: '<</Title 6 0 R/Parent 4 0 R>>' },
          { number: 8, body: '<</FT/Ch/T(a)/Opt 9 0 R/V 10 0 R>>' },
          { number: 9, body: '[(b)<EFBBBFE38182>]' },
          { number: 10, body: streamBody('/Filter/ASCIIHexDecode', 'EFBBBFE38182>') },
        ],
      },
    ],
    { header: '%PDF-2.0' },
  ).bytes;

// Three GTS_PDFX output intents, of which the PDF/X-4 rules check the first and find that there is a second.
const severalIntentsSource = () =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OutputIntents[4 0 R 5 0 R 6 0 R]>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 9 9]/TrimBox[0 0 9 9]/Resources<<>>>>' },
        ...[4, 5, 6].map(number => ({ number, body: '<</S/GTS_PDFX/OutputConditionIdentifier(FOGRA39)>>' })),
      ],
    },
  ]).bytes;

// A JavaScript name tree, which decides the PDF/X-4 JavaScript rule before the rule reads actions, beside 20 actions whose S entries are one indirect name.
const javascriptNameTreeSource = () =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R/Names<</JavaScript<<>>>>/Actions 5 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>' },
        { number: 5, body: `[${Array.from({ length: 20 }, (_, index) => `<</S 6 0 R/Index ${String(index)}>>`).join(' ')}]` },
        { number: 6, body: `/${'J'.repeat(120)}` },
      ],
    },
  ]).bytes;

// A stream with an LZWDecode filter, which the PDF/X-4 LZW search meets first and which decides the rule, beside 10 streams whose Filter is one indirect name that the search no longer needs to read.
const lzwFilterFoundSource = () =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        // The last item is reached first, so the search ends before it reads the Filter of another stream.
        { number: 1, body: `<</Type/Catalog/Pages 2 0 R/Extra[${Array.from({ length: 10 }, (_, index) => `${String(10 + index)} 0 R`).join(' ')} 5 0 R]>>` },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>' },
        { number: 5, body: streamBody('/Filter/LZWDecode', 'x') },
        { number: 6, body: `/${'F'.repeat(4000)}` },
        ...Array.from({ length: 10 }, (_, index) => ({ number: 10 + index, body: streamBody('/Filter 6 0 R', 'x') })),
      ],
    },
  ]).bytes;

// A catalog packet with namespace declarations, attributes, elements with and without content, a property that occurs twice, a comment and an entity, beside an Info title.
const xmpPacketSource = () =>
  buildPdf([
    {
      xref: 'classic',
      trailer: `/Root 1 0 R/Info 5 0 R/ID[<${'01'.repeat(16)}><${'02'.repeat(16)}>]`,
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R/Metadata 4 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<<>>>>' },
        {
          number: 4,
          body: streamBody(
            '/Type/Metadata/Subtype/XML',
            '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><!-- c -->' +
              '<rdf:Description rdf:about="" xmlns:pdf="http://ns.adobe.com/pdf/1.3/" pdf:Producer="P"/><rdf:Description rdf:about="" xmlns:p="urn:p"><p:one/><p:two>a &amp; b</p:two><p:one/></rdf:Description>' +
              '</rdf:RDF></x:xmpmeta><?xpacket end="w"?>',
          ),
        },
        { number: 5, body: '<</Title(T)>>' },
      ],
    },
  ]).bytes;

// An object that never closes its string holds 10 packet headers.
const packetHeadersSource = () =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<<>>>>' },
        { number: 4, body: `(${'<?xpacket begin='.repeat(10)}` },
      ],
    },
  ]).bytes;

const flate = (dictionary: string, data: Uint8Array): string => streamBody(`${dictionary}/Filter/FlateDecode`, latin1Text(deflateZlib(data)));

// A clip of four Bézier curves around the middle of the page, which flattening turns into more than 16 edges.
const CURVE_CLIP = '100 20 m 144 20 180 56 180 100 c 180 144 144 180 100 180 c 56 180 20 144 20 100 c 20 56 56 20 100 20 c h W n';
const FILL = '0 0 10 10 re f';

// A page that draws a Flate DeviceRGB image of 64 by 64 samples, object 5.
const convertedImageObjects: ReadonlyArray<TestObject> = [
  { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
  { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
  { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</XObject<</Im 5 0 R>>>>/Contents 4 0 R>>' },
  { number: 4, body: streamBody('', 'q 64 0 0 64 10 10 cm /Im Do Q') },
  {
    number: 5,
    body: flate(
      '/Type/XObject/Subtype/Image/Width 64/Height 64/ColorSpace/DeviceRGB/BitsPerComponent 8',
      Uint8Array.from({ length: 64 * 64 * 3 }, (_, index) => (index * 37) % 251),
    ),
  },
];

// The page in a file whose trailer has an ID, so that a save derives the second identifier from a body that holds the converted image (ISO 32000-1:2008, 14.4).
const convertedImageSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([{ xref: 'classic', trailer: `/Root 1 0 R/ID[<${'11'.repeat(16)}><${'22'.repeat(16)}>]`, objects: convertedImageObjects }]).bytes;

// A page that draws a DeviceRGB image of 2 by 2 samples behind FlateDecode then ASCIIHexDecode, whose end-of-data marker comes before 1 MiB of spaces.
const chainedConversionSource = (): Uint8Array<ArrayBuffer> =>
  onePage('/XObject<</Im 5 0 R>>', '/Im Do', [
    {
      number: 5,
      body: streamBody(
        '/Type/XObject/Subtype/Image/Width 2/Height 2/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter[/FlateDecode/ASCIIHexDecode]',
        latin1Text(deflateZlib(latin1Bytes(`0AC81E5A28FA053C78DC0F50>${' '.repeat(1_048_576)}`))),
      ),
    },
  ]);

// One gray sample behind `filters` ASCIIHexDecode filters.
const hexedSample = (filters: number): string => {
  let data = 'a';
  for (let count = 0; count < filters; count++) {
    data = `${Array.from(latin1Bytes(data), byte => byte.toString(16).padStart(2, '0')).join('')}>`;
  }
  return data;
};

// Two pages that paint one tiling pattern without Resources of its own, which draws a form and a gray image behind five filters by names the Resources of both give, the first under a luminosity mask whose group draws one behind three and an inline image behind four, whose filter names tell that none of them is compressed.
const filteredImagesSource = (): Uint8Array<ArrayBuffer> => {
  const form = '/Type/XObject/Subtype/Form/BBox[0 0 9 9]';
  const entries = '/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray';
  const names = '/Pattern<</P 8 0 R>>/XObject<</Fm 10 0 R/Im 9 0 R>>';
  return buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2/MediaBox[0 0 9 9]>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/Resources<<${names}/ExtGState<</M<</SMask<</S/Luminosity/G 6 0 R>>>>>>>>/Contents 5 0 R>>` },
        { number: 4, body: `<</Type/Page/Parent 2 0 R/Resources<<${names}/ExtGState<</M<<>>>>>>/Contents 5 0 R>>` },
        { number: 5, body: streamBody('', '/M gs /Pattern cs /P scn 0 0 9 9 re f') },
        {
          number: 6,
          body: streamBody(
            `${form}/Group<</S/Transparency/CS/DeviceRGB>>/Resources<</XObject<</Im 7 0 R>>>>`,
            `/Im Do BI/W 1/H 1/BPC 8/CS/G/F[${'/AHx'.repeat(4)}] ID ${hexedSample(4)} EI`,
          ),
        },
        { number: 7, body: streamBody(`${entries}/Filter[${'/ASCIIHexDecode'.repeat(3)}]`, hexedSample(3)) },
        { number: 8, body: streamBody('/Type/Pattern/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 9 9]/XStep 9/YStep 9', '/Fm Do /Im Do') },
        { number: 9, body: streamBody(`${entries}/Filter[${'/ASCIIHexDecode'.repeat(5)}]`, hexedSample(5)) },
        { number: 10, body: streamBody(`${form}/Resources<<>>`, '0 0 5 5 re f') },
      ],
    },
  ]).bytes;
};

// Two pages whose Resources name one XObject category of three images, and which each move an inline JPEG to an image XObject beside them.
const inlineNamesSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</XObject 6 0 R>>/Contents 5 0 R>>' },
        { number: 4, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</XObject 6 0 R>>/Contents 5 0 R>>' },
        { number: 5, body: streamBody('', 'BI /W 1 /H 1 /BPC 8 /CS /RGB /F /DCT ID\nabc\nEI') },
        { number: 6, body: '<</PWIM0 7 0 R/PWIM1 7 0 R/PWIM2 7 0 R>>' },
        { number: 7, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', 'a') },
      ],
    },
  ]).bytes;

// A page that draws a DeviceCMYK image, a form that draws a DeviceRGB JPEG and, in a luminosity mask, a DeviceGray image, none of which conversion decodes, behind two Filter arrays of 34 names, more than a decode takes.
const filterNamesSource = (): Uint8Array<ArrayBuffer> => {
  const image = '/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8';
  const form = '/Type/XObject/Subtype/Form/BBox[0 0 200 200]';
  const names = '/ASCIIHexDecode'.repeat(33);
  return onePage('/XObject<</Im 5 0 R/Fm 6 0 R>>/ExtGState<</M 7 0 R>>', '/Im Do /M gs /Fm Do', [
    { number: 5, body: streamBody(`${image}/ColorSpace/DeviceCMYK/Filter 11 0 R`, 'data') },
    { number: 6, body: streamBody(`${form}/Resources<</XObject<</Im 8 0 R>>>>`, '/Im Do') },
    { number: 7, body: '<</Type/ExtGState/SMask<</Type/Mask/S/Luminosity/G 9 0 R>>>>' },
    { number: 8, body: streamBody(`${image}/ColorSpace/DeviceRGB/Filter 12 0 R`, 'data') },
    { number: 9, body: streamBody(`${form}/Group<</S/Transparency/CS/DeviceRGB>>/Resources<</XObject<</Im 10 0 R>>>>`, '/Im Do') },
    { number: 10, body: streamBody(`${image}/ColorSpace/DeviceGray/Filter 11 0 R`, 'data') },
    { number: 11, body: `[${names}/FlateDecode]` },
    { number: 12, body: `[${names}/DCTDecode]` },
  ]);
};

const FAR_NUMBER = 70_000;
// The page in a file without an ID whose update adds object FAR_NUMBER, so that a cross-reference stream numbered above it would pass the reader cutoff and a save asked to pack objects writes the unpacked layout instead.
const convertedImageFallbackSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    { xref: 'classic', trailer: '/Root 1 0 R', objects: convertedImageObjects },
    { xref: 'classic', trailer: '/Root 1 0 R', objects: [{ number: FAR_NUMBER, body: '(far)' }] },
  ]).bytes;

const paintsSource = (): Uint8Array<ArrayBuffer> => {
  const resources = [
    '/ColorSpace<</IX[/Indexed/DeviceRGB 2 10 0 R]/IC[/ICCBased 11 0 R]/S0[/Separation/Sampled/DeviceCMYK 12 0 R]',
    '/S2[/Separation/Exponential/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0.2 0.9 0.1 0]/N 1>>]',
    '/S3[/Separation/Stitched/DeviceCMYK<</FunctionType 3/Domain[0 1]/Functions[<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[1 0 0 0]/N 1>><</FunctionType 2/Domain[0 1]/C0[1 0 0 0]/C1[1 1 0 0]/N 2>>]/Bounds[0.4]/Encode[0 1 0 1]>>]',
    '/S4[/DeviceN[/Cyan/Varnish]/DeviceCMYK 13 0 R]>>',
    '/Shading<</Sh<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 50 30]/Function<</FunctionType 2/Domain[0 1]/C0[0.1 0.8 0.3]/C1[0.9 0.4 0.2]/N 1>>>>>>',
    '/XObject<</Fm 14 0 R/Im 15 0 R>>/Font<</T3 16 0 R>>',
  ].join('');
  const content = [
    `q 10 10 m 190 10 l 190 190 l 10 190 l h W n /IX cs 1 sc ${FILL} 2 sc ${FILL} 1 sc ${FILL} /IC cs 0.2 0.4 0.6 sc ${FILL}`,
    `/S0 cs 0.25 scn ${FILL} 0.75 scn ${FILL} 0.25 scn ${FILL} /S2 cs 0.3 scn ${FILL} 0.6 scn ${FILL}`,
    `/S3 cs 0.2 scn ${FILL} 0.7 scn ${FILL} /S4 cs 0.3 0.6 scn ${FILL} 0.9 0.1 scn ${FILL} /Sh sh Q`,
    `q ${CURVE_CLIP} /Fm Do /Fm Do 1 0 0 rg /Fm Do /Fm Do q 20 0 0 10 40 40 cm /Im Do Q`,
    'q 8 0 0 4 60 60 cm BI /W 2 /H 1 /CS /G /BPC 8 ID \u0010ð EI Q 0 0 1 rg BT /T3 12 Tf 30 120 Td (abba) Tj ET Q',
  ].join(' ');
  const glyphA = '1000 0 d0 0.2 0.5 0.1 rg 0 0 600 700 re f';
  const glyphB = '1000 0 0 0 800 700 d1 0 0 800 700 re f';
  return onePage(resources, content, [
    { number: 10, body: flate('', Uint8Array.of(255, 0, 0, 0, 128, 255, 20, 40, 60)) },
    { number: 11, body: flate('/N 3', srgbProfileBytes()) },
    {
      number: 12,
      body: streamBody(
        '/FunctionType 0/Domain[0 1]/Range[0 1 0 1 0 1 0 1]/Size[3]/BitsPerSample 8',
        latin1Text(Uint8Array.of(0, 0, 0, 0, 200, 40, 10, 0, 255, 120, 0, 30)),
      ),
    },
    { number: 13, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1 0 1]', '{ 2 copy add 2 div exch 0.5 mul }') },
    {
      number: 14,
      body: flate('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<<>>', latin1Bytes('0 0 30 30 re f 0.4 g 5 5 20 20 re f 2 w 10 10 m 40 40 l S')),
    },
    {
      number: 15,
      body: flate('/Type/XObject/Subtype/Image/Width 2/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8', Uint8Array.of(12, 83, 200, 90, 153, 66)),
    },
    {
      number: 16,
      body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 17 0 R/b 18 0 R>>/Encoding<</Differences[97/a/b]>>/FirstChar 97/LastChar 98/Widths[1000 1000]/Resources<<>>>>',
    },
    { number: 17, body: streamBody('', glyphA) },
    { number: 18, body: streamBody('', glyphB) },
  ]);
};

// A page whose text selects a font, then six fonts of 90,000 values each, which together count more than the content interpreter's font cache keeps, so that the cache drops the first font, and then the first font again, which the cache reads again and charges its counted bytes.
const reloadedFontSource = (): Uint8Array<ArrayBuffer> => {
  const pads = [11, 12, 13, 14, 15, 16];
  const resources = `/Font<</A 10 0 R${pads.map(number => `/P${String(number)} ${String(number)} 0 R`).join('')}>>`;
  const content = `BT /A 10 Tf 10 10 Td (a) Tj ${pads.map(number => `/P${String(number)} 10 Tf (a) Tj`).join(' ')} /A 10 Tf (a) Tj ET`;
  return onePage(resources, content, [
    { number: 10, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    ...pads.map(number => ({ number, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(90_000)}]>>` })),
  ]);
};

// A page whose text shows a glyph of a CIDFontType2 font that embeds a TrueType program, maps the glyph's code through a ToUnicode CMap and has a W array of three entries, then selects six fonts of 90,000 values each, so that the content interpreter's font cache drops the first font, and shows the glyph again, so that the cache reads the font again, charges its counted bytes and builds its text again, while its W entries and its program, kept by the cache, are not built or decoded again.
const reloadedProgramSource = (): Uint8Array<ArrayBuffer> => {
  const pads = [21, 22, 23, 24, 25, 26];
  const resources = `/Font<</A 10 0 R${pads.map(number => `/P${String(number)} ${String(number)} 0 R`).join('')}>>`;
  const content = `BT /A 10 Tf 10 10 Td <0001> Tj ${pads.map(number => `/P${String(number)} 10 Tf (a) Tj`).join(' ')} /A 10 Tf <0001> Tj ET`;
  return onePage(resources, content, [
    { number: 10, body: '<</Type/Font/Subtype/Type0/BaseFont/Boxes/Encoding/Identity-H/DescendantFonts[11 0 R]/ToUnicode 14 0 R>>' },
    {
      number: 11,
      body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Boxes/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 500/W[1[600 650] 3 9 700]/FontDescriptor 12 0 R>>',
    },
    { number: 12, body: '<</Type/FontDescriptor/FontName/Boxes/Flags 4/Ascent 800/Descent -200/FontFile2 13 0 R>>' },
    { number: 13, body: streamBody('', latin1Text(paddedTrueTypeProgram(0))) },
    {
      number: 14,
      body: streamBody(
        '',
        '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /Boxes def 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfchar <0001> <0041> endbfchar endcmap CMapName currentdict /CMap defineresource pop end end',
      ),
    },
    ...pads.map(number => ({ number, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(90_000)}]>>` })),
  ]);
};

// A page whose text shows a glyph of a CIDFontType2 font whose FontFile2 stream holds paddedTrueTypeProgram(30_000), of 30,824 bytes, hex-encoded, read for the glyph's box; under a maxHeldBytes of 36,907, 24,576 bytes past the 12,331 that extractText holds before the program with no parsed object kept, its decoder's buffer grows to 16,384 bytes beside the 8,192 it replaces and is refused growing to 32,768, charged the 16,384 bytes it wrote.
const heldProgramSource = (): Uint8Array<ArrayBuffer> =>
  onePage('/Font<</A 10 0 R>>', 'BT /A 10 Tf 10 10 Td <0001> Tj ET', [
    { number: 10, body: '<</Type/Font/Subtype/Type0/BaseFont/Boxes/Encoding/Identity-H/DescendantFonts[11 0 R]>>' },
    {
      number: 11,
      body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Boxes/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 500/FontDescriptor 12 0 R>>',
    },
    { number: 12, body: '<</Type/FontDescriptor/FontName/Boxes/Flags 4/Ascent 800/Descent -200/FontFile2 13 0 R>>' },
    {
      number: 13,
      body: streamBody('/Filter/ASCIIHexDecode', `${[...paddedTrueTypeProgram(30_000)].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`),
    },
  ]);

// A page whose text shows a glyph of a CIDFontType2 font whose CIDToGIDMap stream of 40,000 bytes, hex-encoded, maps CID 1 to glyph 1 and every other CID to glyph 0 (ISO 32000-1:2008, Table 117); under a maxHeldBytes of 49,809, 49,152 bytes past the 657 that extractText holds before the map with no parsed object kept, its decoder's buffer grows to 32,768 bytes beside the 16,384 it replaces and is refused growing to 65,536, charged the 32,768 bytes it wrote.
const heldCidToGidSource = (): Uint8Array<ArrayBuffer> =>
  onePage('/Font<</A 10 0 R>>', 'BT /A 10 Tf 10 10 Td <0001> Tj ET', [
    { number: 10, body: '<</Type/Font/Subtype/Type0/BaseFont/Boxes/Encoding/Identity-H/DescendantFonts[11 0 R]>>' },
    {
      number: 11,
      body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Boxes/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 500/CIDToGIDMap 13 0 R/FontDescriptor 12 0 R>>',
    },
    { number: 12, body: '<</Type/FontDescriptor/FontName/Boxes/Flags 4/Ascent 800/Descent -200>>' },
    { number: 13, body: streamBody('/Filter/ASCIIHexDecode', `${Array.from({ length: 40_000 }, (_, at) => (at === 3 ? '01' : '00')).join('')}>`) },
  ]);

// The page of heldCidToGidSource with a W array of 500 widths from CID 0 (ISO 32000-1:2008, 9.7.4.3), whose lookup is built after the map is decoded; under a maxHeldBytes of 114,704, one byte under the 657 bytes that extractText holds before the map with no parsed object kept, the 40,000 of the decoded map, which stay taken until the font cache counts the font, and the 74,048 of the W lookup, its entries and the W2 lookup, the W2 lookup is refused, charged what the load read before it.
const heldCidToGidWidthsSource = (): Uint8Array<ArrayBuffer> =>
  onePage('/Font<</A 10 0 R>>', 'BT /A 10 Tf 10 10 Td <0001> Tj ET', [
    { number: 10, body: '<</Type/Font/Subtype/Type0/BaseFont/Boxes/Encoding/Identity-H/DescendantFonts[11 0 R]>>' },
    {
      number: 11,
      body: `<</Type/Font/Subtype/CIDFontType2/BaseFont/Boxes/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 500/W[0[${Array.from({ length: 500 }, () => '500').join(' ')}]]/CIDToGIDMap 13 0 R/FontDescriptor 12 0 R>>`,
    },
    { number: 12, body: '<</Type/FontDescriptor/FontName/Boxes/Flags 4/Ascent 800/Descent -200>>' },
    { number: 13, body: streamBody('/Filter/ASCIIHexDecode', `${Array.from({ length: 40_000 }, (_, at) => (at === 3 ? '01' : '00')).join('')}>`) },
  ]);

// A page that fills a rectangle in a Separation space whose tint transform is a sampled function of 20,000 samples of 8 bits (ISO 32000-1:2008, 7.10.2), hex-encoded; under a maxHeldBytes of 49,823, 49,151 bytes past the 672 that walkPaints holds before the transform with no parsed object kept, its decoder's buffer grows to 16,384 bytes beside the 8,192 it replaces and is refused growing to 32,768, charged the 16,384 bytes it wrote.
const heldTintSource = (): Uint8Array<ArrayBuffer> =>
  onePage('/ColorSpace<</CS0 10 0 R>>', '/CS0 cs 0.3 scn 0 0 10 10 re f', [
    { number: 10, body: '[/Separation/Spot/DeviceGray 11 0 R]' },
    {
      number: 11,
      body: streamBody(
        '/FunctionType 0/Domain[0 1]/Range[0 1]/Size[20000]/BitsPerSample 8/Filter/ASCIIHexDecode',
        `${Array.from({ length: 20_000 }, (_, at) => (at % 256).toString(16).padStart(2, '0')).join('')}>`,
      ),
    },
  ]);

// A page that selects font 10, fills a rectangle, at whose paint the walk sets font 10 to the Type 3 font 11, whose glyph A fills a box, draws a form that selects font 10 and shows A, selects three fonts of 90,000 values each, so that the content interpreter's font cache drops font 10, and draws the form again: font 10 is read again, charged its count, where its first selection after the edit is.
const editedFontSource = (): Uint8Array<ArrayBuffer> =>
  onePage(
    '/Font<</A 10 0 R/P 20 0 R/U 21 0 R/V 22 0 R>> /XObject<</Fm 15 0 R>>',
    'q BT /A 10 Tf ET Q 0 0 1 rg 0 0 5 5 re f 0 g /Fm Do q BT /P 10 Tf /U 10 Tf /V 10 Tf ET Q /Fm Do',
    [
      { number: 10, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
      {
        number: 11,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 500 500]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</A 13 0 R>>/Encoding<</Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[500]>>',
      },
      { number: 13, body: streamBody('', '500 0 d0 1 0 0 rg 0 0 500 500 re f') },
      { number: 15, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 60 30] /Resources<</Font<</A 10 0 R>>>>', 'BT /A 10 Tf 1 0 0 1 20 10 Tm (A) Tj ET') },
      ...[20, 21, 22].map(number => ({ number, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(90_000)}]>>` })),
    ],
  );

// The charge of walking the first page of `document` with `forms`, whose visit sets font 10 to font 11 at the first paint.
const editedFontWalk = (document: LoadedDocument, forms: 'every-draw' | 'once-per-state'): void => {
  let paints = 0;
  walkPaints(
    document,
    0,
    () => {
      paints++;
      if (paints === 1) {
        document.set(pdfReference(10, 0), document.get(pdfReference(11, 0)));
      }
      return undefined;
    },
    { forms },
  );
};

// Three fonts of 90,000 values each, objects 20 to 22, which together count more than the content interpreter's font cache keeps, and the content that selects them as P, U and V.
const PAD_FONTS: ReadonlyArray<TestObject> = [20, 21, 22].map(number => ({
  number,
  body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(90_000)}]>>`,
}));
const PAD_RESOURCES = '/P 20 0 R/U 21 0 R/V 22 0 R';
const PAD_SELECTIONS = '/P 10 Tf /U 10 Tf /V 10 Tf';
// A direct Type 0 font with W and W2 arrays, selected again after the three pad fonts drop it.
const directFontFormSource = (): Uint8Array<ArrayBuffer> => {
  const descendant =
    '<</Type/Font/Subtype/CIDFontType0/BaseFont/Boxes/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/W[1[600 650]]/W2[1[-900 300 880]]>>';
  const font = `<</Type/Font/Subtype/Type0/BaseFont/Boxes/Encoding/Identity-V/DescendantFonts[${descendant}]>>`;
  return onePage(`/Font<</A${font}${PAD_RESOURCES}>>`, `BT /A 10 Tf <0001> Tj ${PAD_SELECTIONS} /A 10 Tf <0001> Tj ET`, PAD_FONTS);
};

// Object 30, which no font reads, and object 31, whose value an edit sets it to.
const UNREAD_OBJECTS: ReadonlyArray<TestObject> = [
  { number: 30, body: '<</N 1>>' },
  { number: 31, body: '<</N 2>>' },
];

// Walks the first page of `document` drawing every form at each draw, calling the nth of `edits` at the nth fill and checking that the page has one fill for each edit.
const walkEditingAtFills = (document: LoadedDocument, edits: ReadonlyArray<() => void>): void => {
  let fills = 0;
  walkPaints(
    document,
    0,
    paint => {
      if (paint.operation === 'fill') {
        edits[fills]?.();
        fills++;
      }
      return undefined;
    },
    { forms: 'every-draw' },
  );
  expect(fills, 'The page must fill once for each edit.').toBe(edits.length);
};

// Sets object `number` of `document` to the value of object `from`.
const setTo = (document: LoadedDocument, number: number, from: number) => (): void => {
  document.set(pdfReference(number, 0), document.get(pdfReference(from, 0)));
};

// A fill, at which the walk sets object 30, then shows a glyph in the Type 0 font A, object 10, and in D, the same font written directly in the page's resources, both with W entries for CID 1, selects the three pad fonts, so that the font cache drops A and D, shows the glyph in D again, then a fill, at which the walk sets object 30 again, and the glyph in A again: each font read again takes a new identity, so its W entries are built and charged again.
const recordAfterEditSource = (): Uint8Array<ArrayBuffer> => {
  const font = '/Type/Font/Subtype/Type0/BaseFont/Boxes/Encoding/Identity-H/DescendantFonts[11 0 R]';
  return onePage(
    `/Font<</A 10 0 R/D<<${font}>>${PAD_RESOURCES}>>`,
    `0 0 1 1 re f BT /A 10 Tf <0001> Tj /D 10 Tf <0001> Tj ${PAD_SELECTIONS} /D 10 Tf <0001> Tj ET 0 0 1 1 re f BT /A 10 Tf <0001> Tj ET`,
    [
      { number: 10, body: `<<${font}>>` },
      {
        number: 11,
        body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Boxes/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 500/W[1[600 650] 3 9 700]/FontDescriptor 12 0 R>>',
      },
      { number: 12, body: '<</Type/FontDescriptor/FontName/Boxes/Flags 4/Ascent 800/Descent -200>>' },
      ...PAD_FONTS,
      ...UNREAD_OBJECTS,
    ],
  );
};

// Font A, object 10, selected, dropped by the three pad fonts and selected again with no edit made, so that it takes back its identity, then a fill, at which the walk sets object 30, which A does not read, and A selected again: a font that took back its identity records into the read set of the model it replaces, so it is read again only after an edit of an object that set holds, and this selection charges only the entry of the edit log it reads.
const reusedRecordEditedSource = (): Uint8Array<ArrayBuffer> =>
  onePage(`/Font<</A 10 0 R${PAD_RESOURCES}>>`, `BT /A 10 Tf ${PAD_SELECTIONS} /A 10 Tf ET 0 0 1 1 re f BT /A 10 Tf 1 1 Td (a) Tj ET`, [
    { number: 10, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    ...PAD_FONTS,
    ...UNREAD_OBJECTS,
  ]);

// Font A, object 10, selected, then a fill, at which the walk sets objects 30, 31 and 30 again, none of which A reads, and A selected again: the selection reads the three entries of the edit log, the first of which the second edit of object 30 superseded, and charges one byte for each.
const editLogSource = (): Uint8Array<ArrayBuffer> =>
  onePage('/Font<</A 10 0 R>>', 'BT /A 10 Tf ET 0 0 1 1 re f BT /A 10 Tf ET', [
    { number: 10, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    ...UNREAD_OBJECTS,
  ]);

// A form whose resources hold font F, of `baseFont`, directly, and which shows a glyph in F.
const directFontForm = (baseFont: string): string =>
  streamBody(
    `/Type/XObject/Subtype/Form/BBox[0 0 20 20]/Resources<</Font<</F<</Type/Font/Subtype/Type1/BaseFont/${baseFont}>>>>>>`,
    'BT /F 10 Tf 1 1 Td (a) Tj ET',
  );

// Form 15, whose resources hold font F, Helvetica, directly, drawn, then a fill, at which the walk sets object 30, the form drawn again, then a fill, at which the walk sets form 15 to form 16, the same with F in Courier, and the form drawn again, on a document that keeps no parsed object: the second draw reads an equal value of F, which reads nothing again, and the third a different one, read again and charged its count.
const directFontValuesSource = (): Uint8Array<ArrayBuffer> =>
  onePage('/XObject<</Fm 15 0 R>>', '/Fm Do 0 0 1 1 re f /Fm Do 0 0 1 1 re f /Fm Do', [
    { number: 15, body: directFontForm('Helvetica') },
    { number: 16, body: directFontForm('Courier') },
    ...UNREAD_OBJECTS,
  ]);

// Form 15, whose resources hold font F directly, a dictionary `font` whose comparison with an equal value passes MAX_COMPARED_FONT_STEPS, drawn, then a fill, at which the walk sets object 30, and the form drawn again, on a document that keeps no parsed object: the second draw compares an equal value of F in full, charging each step past the bound, and keeps the font. With `dropped`, the page then selects the three pad fonts, which drop F, and draws the form again, which reads F again, charged its count.
const pastBoundFontSource = (font: string, dropped: boolean): Uint8Array<ArrayBuffer> =>
  onePage(
    `/XObject<</Fm 15 0 R>>${dropped ? `/Font<<${PAD_RESOURCES}>>` : ''}`,
    `/Fm Do 0 0 1 1 re f /Fm Do${dropped ? ` BT ${PAD_SELECTIONS} ET /Fm Do` : ''}`,
    [
      { number: 15, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 20 20]/Resources<</Font<</F${font}>>>>`, 'BT /F 10 Tf ET') },
      ...UNREAD_OBJECTS,
      ...(dropped ? PAD_FONTS : []),
    ],
  );
// A Helvetica font with a Pad of 4,100 zeros, kept whole by its model, and a Type 0 font whose descendant, written directly, holds a direct W of 4,100 widths, which its model keeps a copy of without W and compares through the canonical form of the dictionary as written, which its count takes in.
const PAST_BOUND_PAD_FONT = `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(4100)}]>>`;
const PAST_BOUND_W_FONT = `<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType0/BaseFont/X/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/W[1[${'500 '.repeat(4100)}]]>>]>>`;

// Form 15, whose resources hold font F directly, a Type 0 font whose descendant, written directly, holds a direct W of 10 widths, which its model keeps a copy of without W and compares through the canonical form of the dictionary as written, drawn, then a fill, and the form drawn again.
const incomparableFontSource = (): Uint8Array<ArrayBuffer> =>
  onePage('/XObject<</Fm 15 0 R>>', '/Fm Do 0 0 1 1 re f /Fm Do', [
    {
      number: 15,
      body: streamBody(
        `/Type/XObject/Subtype/Form/BBox[0 0 20 20]/Resources<</Font<</F<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType0/BaseFont/X/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/W[1[${'500 '.repeat(10)}]]>>]>>>>>>`,
        'BT /F 10 Tf ET',
      ),
    },
  ]);

// The dictionary `entries` holds under `key`.
const dictionaryAt = (entries: PdfDictionaryEntries, key: string): PdfDictionaryEntries => {
  const value = entries.get(latin1Bytes(key));
  assert(value?.kind === 'dictionary', `${key} must be a dictionary.`);
  return value.entries;
};

// A copy of `entries` with `value` under `key`.
const withEntry = (entries: PdfDictionaryEntries, key: string, value: PdfDirectObject): PdfDictionaryEntries =>
  new PdfDictionaryEntries([...entries.entries(), [latin1Bytes(key), value]]);

// Sets form 15 of `document` to a copy whose font F also holds a Junk dictionary of 20,001 entries: A, an exact real of 10^400 over 10^400, whose numerator and denominator each convert to an infinite double, so that it compares as NaN and no value equals it, and K00000 to K19999, zeros.
const setIncomparableFont = (document: LoadedDocument) => (): void => {
  const form = document.get(pdfReference(15, 0));
  assert(form.kind === 'stream', 'Object 15 must be a form.');
  const resources = dictionaryAt(form.dictionary, 'Resources');
  const fonts = dictionaryAt(resources, 'Font');
  const junk = new PdfDictionaryEntries([
    [latin1Bytes('A'), pdfReal({ numerator: 10n ** 400n, denominator: 10n ** 400n })],
    ...Array.from({ length: 20_000 }, (_, index): [Uint8Array, PdfDirectObject] => [latin1Bytes(`K${String(index).padStart(5, '0')}`), pdfInteger(0)]),
  ]);
  const font = withEntry(dictionaryAt(fonts, 'F'), 'Junk', pdfDictionary(junk));
  const dictionary = withEntry(
    form.dictionary,
    'Resources',
    pdfDictionary(withEntry(resources, 'Font', pdfDictionary(withEntry(fonts, 'F', pdfDictionary(font))))),
  );
  document.set(pdfReference(15, 0), { ...form, dictionary });
};

// Font A, object 10, a Type 0 font whose descendant's W array, object 40, holds references to the 17 even objects from 100 to 132, which its load reads and which build no W entry, selected, then a fill, at which the walk sets object 101, which A does not read, and A selected again: A keeps the objects it read as at most 16 ranges, so the first ranges join over 101 and A is read again, charged its count.
const readRangeGapSource = (): Uint8Array<ArrayBuffer> =>
  onePage('/Font<</A 10 0 R>>', 'BT /A 10 Tf ET 0 0 1 1 re f BT /A 10 Tf ET', [
    {
      number: 10,
      body: '<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType0/BaseFont/X/W 40 0 R>>]>>',
    },
    { number: 40, body: `[0[${Array.from({ length: 17 }, (_, index) => `${String(100 + 2 * index)} 0 R`).join(' ')}]]` },
    ...Array.from({ length: 34 }, (_, index) => ({ number: 100 + index, body: '0' })),
  ]);

// A page that selects font A, whose Widths names object 2,147,483,648, past every number the cross-reference stream lists, fills a rectangle and selects A again; the stream lists object 2,147,483,647, so an object added at the fill takes 2,147,483,648.
const addedPastListedSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'stream',
      xrefStreamNumber: 5,
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</Font<</A 10 0 R>>>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', 'BT /A 10 Tf ET 0 0 1 1 re f BT /A 10 Tf ET') },
        { number: 10, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 65/Widths 2147483648 0 R>>' },
        { number: 2_147_483_647, body: 'null' },
      ],
    },
  ]).bytes;

// A page that selects font A, whose ToUnicode CMap maps A to "fi", then six fonts of 90,000 values each in a saved graphics state, so that the content interpreter's font cache drops A, and then shows three As in A, which the restored state still holds, so that the text of each glyph is built and charged again.
const droppedTextSource = (): Uint8Array<ArrayBuffer> => {
  const pads = [21, 22, 23, 24, 25, 26];
  const resources = `/Font<</A 10 0 R${pads.map(number => `/P${String(number)} ${String(number)} 0 R`).join('')}>>`;
  const content = `BT /A 10 Tf ET q BT ${pads.map(number => `/P${String(number)} 10 Tf`).join(' ')} ET Q BT 10 10 Td (AAA) Tj ET`;
  return onePage(resources, content, [
    { number: 10, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/ToUnicode 11 0 R>>' },
    { number: 11, body: streamBody('', '1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <41> <00660069> endbfchar') },
    ...pads.map(number => ({ number, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(90_000)}]>>` })),
  ]);
};

// A page that selects Type 0 font A, then B, C and D each in a saved graphics state of its own, each font counting 0.55 of what the content interpreter's font cache keeps, and shows a glyph after each Q in the font the restored state selected. The cache drops A, B and C while states hold them, and the reserve of dropped fonts that states hold, which keeps 16 MiB counted, releases A and then B to keep C, so that the glyphs shown after the last two Qs read B and A again, each charged nothing past what the Tf that selected it charged, without the count a Tf selecting it again would charge.
const RESTORED_FONTS_CONTENT =
  'BT 10 10 Td /A 10 Tf ET q BT /B 10 Tf ET q BT /C 10 Tf ET q BT /D 10 Tf <0001> Tj ET Q BT <0001> Tj ET Q BT <0001> Tj ET Q BT <0001> Tj ET';
// The same fonts, with only a TJ number after the last Q, which reads A again to find the writing mode it moves along, charged nothing past what the Tf that selected it charged.
const RESTORED_NUMBER_CONTENT = 'BT 10 10 Td /A 10 Tf ET q BT /B 10 Tf ET q BT /C 10 Tf ET q BT /D 10 Tf <0001> Tj ET Q Q Q BT [-1000] TJ ET';
const restoredFontsSource = (content: string): Uint8Array<ArrayBuffer> => {
  const names = ['A', 'B', 'C', 'D'];
  const pad = '[]'.repeat(Math.ceil((0.55 * 16 * 1024 * 1024) / 296));
  const resources = `/Font<<${names.map((name, index) => `/${name} ${String(10 + index)} 0 R`).join('')}>>`;
  return onePage(resources, content, [
    ...names.map((name, index) => ({
      number: 10 + index,
      body: `<</Type/Font/Subtype/Type0/BaseFont/${name}/Encoding/Identity-H/DescendantFonts[20 0 R]/Pad[${pad}]>>`,
    })),
    { number: 20, body: '<</Type/Font/Subtype/CIDFontType0/BaseFont/Restored/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 1000>>' },
  ]);
};

// A page that shows text in three Type 0 fonts sharing one Encoding CMap and one ToUnicode CMap, each damaged in 2,000 entries, so that each font reads every problem of both again.
const sharedCMapProblemsSource = (): Uint8Array<ArrayBuffer> => {
  const names = ['A', 'B', 'C'];
  const codespace = '1 begincodespacerange <00> <FF> endcodespacerange';
  const resources = `/Font<<${names.map((name, index) => `/${name} ${String(10 + index)} 0 R`).join('')}>>`;
  const content = `BT 10 10 Td ${names.map(name => `/${name} 10 Tf <41> Tj`).join(' ')} ET`;
  return onePage(resources, content, [
    ...names.map((_, index) => ({
      number: 10 + index,
      body: '<</Type/Font/Subtype/Type0/BaseFont/Shared/Encoding 20 0 R/DescendantFonts[21 0 R]/ToUnicode 22 0 R>>',
    })),
    { number: 20, body: streamBody('', `${codespace} 1 begincidrange <00> <FF> 0 endcidrange 2000 begincidchar ${'<42> /x '.repeat(2000)}endcidchar`) },
    { number: 21, body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Shared/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 500>>' },
    { number: 22, body: streamBody('', `${codespace} 2001 beginbfchar <41> <0041> ${'<42> <D800> '.repeat(2000)}endbfchar`) },
  ]);
};

// A page that shows two glyphs and then one in two Span sequences naming one property list, whose ActualText has 1,000 characters, inside a sequence with another; both lists hold an indirect MCID.
const sharedActualTextSource = (): Uint8Array<ArrayBuffer> =>
  onePage(
    '/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>/Properties<</O 22 0 R/P 20 0 R>>',
    'BT /F1 10 Tf 10 100 Td /Sect /O BDC /Span /P BDC (A) Tj (A) Tj EMC /Span /P BDC (A) Tj EMC EMC ET',
    [
      { number: 20, body: `<</MCID 21 0 R/ActualText(${'x'.repeat(1000)})>>` },
      { number: 21, body: '3' },
      { number: 22, body: '<</MCID 23 0 R>>' },
      { number: 23, body: '4' },
    ],
  );

// A page with an indirect UserUnit of 20 that shows two glyphs whose em is 0.4 units of user space, too small to see at a UserUnit of 1.
const smallTextSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/UserUnit 5 0 R/Resources<</Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>>>/Contents 4 0 R>>',
        },
        { number: 4, body: streamBody('', 'BT /F1 0.4 Tf 10 100 Td (AA) Tj ET') },
        { number: 5, body: '20' },
      ],
    },
  ]).bytes;

// A page that shows a glyph the right edge of the page cuts and one past it, under a triangular clip that reaches past the page.
const pageEdgeClipSource = (): Uint8Array<ArrayBuffer> =>
  onePage('/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>', '0 0 m 400 0 l 0 400 l h W n BT /F1 10 Tf 197 50 Td (A) Tj 30 0 Td (A) Tj ET', []);

// A page that shows a glyph of a font whose descriptor gives its CapHeight as a reference.
const capHeightSource = (): Uint8Array<ArrayBuffer> =>
  onePage('/Font<</F1 20 0 R>>', 'BT /F1 10 Tf 10 100 Td (A) Tj ET', [
    { number: 20, body: '<</Type/Font/Subtype/Type1/BaseFont/Test/FirstChar 65/LastChar 65/Widths[600]/FontDescriptor 21 0 R>>' },
    {
      number: 21,
      body: '<</Type/FontDescriptor/FontName/Test/Flags 32/FontBBox[0 -200 1000 800]/ItalicAngle 0/Ascent 800/Descent -200/CapHeight 22 0 R/StemV 80>>',
    },
    { number: 22, body: '700' },
  ]);

// A page whose resources name six TrueType fonts, three with each of two subset tags, whose descriptors name two font files of 1,000 and 3,000 bytes: both tags name both files, which tell the subsets apart by their bytes.
const reusedTagsSource = (): Uint8Array<ArrayBuffer> => {
  const fonts = Array.from({ length: 6 }, (_, index) => ({ number: 10 + index, tag: index < 3 ? 'AAAAAA' : 'BBBBBB', descriptor: index % 2 === 0 ? 20 : 22 }));
  return onePage(`/Font<<${fonts.map(({ number }) => `/F${String(number)} ${String(number)} 0 R`).join('')}>>`, '', [
    ...fonts.map(({ number, tag, descriptor }) => ({
      number,
      body: `<</Type/Font/Subtype/TrueType/BaseFont/${tag}+Test/FirstChar 65/LastChar 65/Widths[600]/FontDescriptor ${String(descriptor)} 0 R>>`,
    })),
    { number: 20, body: '<</Type/FontDescriptor/FontName/Test/Flags 32/FontFile2 21 0 R>>' },
    { number: 21, body: streamBody('', 'a'.repeat(1000)) },
    { number: 22, body: '<</Type/FontDescriptor/FontName/Test/Flags 32/FontFile2 23 0 R>>' },
    { number: 23, body: streamBody('', 'b'.repeat(3000)) },
  ]);
};

// A name of 200 bytes, which the document never shares, distinct for each index.
const unsharedName = (index: number): string => `${String(index).padStart(4, '0')}${'n'.repeat(196)}`;

// A page that selects font A, whose dictionary holds 1,000 names of 200 bytes and a dictionary of 100 keys of 200 bytes, then three fonts of 90,000 values each, so that the content interpreter's font cache drops A, and then selects A again, which charges the count A had when it was dropped. A name or key longer than 127 bytes has bytes of its own, never the array the document shares for its spelling, and the count takes them in.
const unsharedNamesSource = (): Uint8Array<ArrayBuffer> => {
  const pads = [21, 22, 23];
  const resources = `/Font<</A 10 0 R${pads.map(number => `/P${String(number)} ${String(number)} 0 R`).join('')}>>`;
  const content = `BT /A 10 Tf ${pads.map(number => `/P${String(number)} 10 Tf`).join(' ')} /A 10 Tf ET`;
  const names = Array.from({ length: 1000 }, (_, index) => `/${unsharedName(index)}`).join(' ');
  const keys = Array.from({ length: 100 }, (_, index) => `/${unsharedName(index)} 0`).join(' ');
  return onePage(resources, content, [
    { number: 10, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Names[${names}]/Keys<<${keys}>>>>` },
    ...pads.map(number => ({ number, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(90_000)}]>>` })),
  ]);
};

// A page whose Resources write font A directly, a Type 0 font whose CIDFontType0 descendant, written directly, holds a direct W of 300 widths, selected, then the three pad fonts, which drop it, and A selected again, which charges the count A had when it was dropped. A font that keeps a copy of a dictionary written directly without its descendant's W counts the canonical form of the dictionary as written, and the count takes it in.
const writtenFontFormSource = (): Uint8Array<ArrayBuffer> => {
  const descendant = `<</Type/Font/Subtype/CIDFontType0/BaseFont/X/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/W[1[${Array.from({ length: 300 }, (_, index) => String(200 + index)).join(' ')}]]>>`;
  return onePage(
    `/Font<</A<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-H/DescendantFonts[${descendant}]>>${PAD_RESOURCES}>>`,
    `BT /A 10 Tf ${PAD_SELECTIONS} /A 10 Tf ET`,
    PAD_FONTS,
  );
};

// A page whose content selects, in turn, `count` distinct direct empty font dictionaries of its Font subdictionary: each counts 4,320 bytes, so the content interpreter's font cache keeps the last 3,883 and records each font it drops, the record counting 592 bytes beside its key, `direct:3.0:` and the resource name in hexadecimal. The first font's name has 84 bytes and every other font's 5, so the records of 6,842 fonts, those dropped when 10,725 are selected, count 4 MiB, the bound on them, and a font more makes the cache forget the record of the first font and charge its count.
const droppedRecordsSource = (count: number): Uint8Array<ArrayBuffer> => {
  const names = Array.from({ length: count }, (_, index) => (index === 0 ? 'A'.repeat(84) : index.toString(36).padStart(5, '0')));
  return onePage(`/Font<<${names.map(name => `/${name}<<>>`).join('')}>>`, `BT ${names.map(name => `/${name} 1 Tf`).join(' ')} ET`, []);
};

// A page that draws `count` forms in turn, each with an empty Resources dictionary of its own and filling a square.
// A walk once per state builds `count` chains of two dictionaries and charges each chain past 4,096.
const keptChainsSource = (count: number): Uint8Array<ArrayBuffer> => {
  const numbers = Array.from({ length: count }, (_, index) => 1000 + index);
  return onePage(
    `/XObject<<${numbers.map(number => `/X${String(number)} ${String(number)} 0 R`).join('')}>>`,
    numbers.map(number => `/X${String(number)} Do`).join(' '),
    numbers.map(number => ({ number, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', '0 0 10 10 re f') })),
  );
};

// `count` `cm` operators scaling by 2 × 10^9, whose product overflows past 33 of them.
const scaled = (count: number): string => '2000000000 0 0 2000000000 0 0 cm '.repeat(count);
// A page that draws form A, then A under 34 `cm` operators whose product overflows (ISO 32000-1:2008, 8.3.4), then form B, whose own 17 `cm` operators overflow under 17 more, under those 17, and then alone, and then fills with pattern P, whose cell draws A, under the 34 and then alone. A walk once per state walks all six draws: none under a matrix that is not finite or in a cell a paint under one draws, and no run that made a paint under one, is kept.
const unplacedFormsSource = (): Uint8Array<ArrayBuffer> => {
  const dictionary = '/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>';
  const fill = '/Pattern cs /P scn 0 0 10 10 re f';
  return onePage(
    '/XObject<</A 100 0 R/B 101 0 R>>/Pattern<</P 102 0 R>>',
    `/A Do q ${scaled(34)}/A Do Q q ${scaled(17)}/B Do Q /B Do q ${scaled(34)}${fill} Q ${fill}`,
    [
      { number: 100, body: streamBody(dictionary, '0 0 10 10 re f') },
      { number: 101, body: streamBody(dictionary, `${scaled(17)}0 0 10 10 re f`) },
      {
        number: 102,
        body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10/Resources<</XObject<</A 100 0 R>>>>', '/A Do'),
      },
    ],
  );
};

// Both draws of F use the colour the page selects once. The empty forms between or after them each build a distinct resource chain.
const inheritedTintSource = (count: number, redraw: 'before' | 'after'): Uint8Array<ArrayBuffer> => {
  const numbers = Array.from({ length: count }, (_, index) => 1000 + index);
  const fillers = numbers.map(number => `/X${String(number)} Do`).join(' ');
  const dictionary = '/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>';
  return onePage(
    `/ColorSpace<</Spot 100 0 R>>/XObject<</F 102 0 R${numbers.map(number => `/X${String(number)} ${String(number)} 0 R`).join('')}>>`,
    `/Spot cs .25 scn /F Do ${redraw === 'before' ? `/F Do ${fillers}` : `${fillers} /F Do`}`,
    [
      { number: 100, body: '[/Separation/Spot/DeviceGray 101 0 R]' },
      { number: 101, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ 1 exch sub }') },
      { number: 102, body: streamBody(dictionary, '0 0 10 10 re f') },
      ...numbers.map(number => ({ number, body: streamBody(dictionary, '') })),
    ],
  );
};

const TINT_CHAIN_CACHE_BYTES = 64 * 1024 * 1024;

const walkInheritedTint = (count: number, redraw: 'before' | 'after') => {
  const document = loadDocument(inheritedTintSource(count, redraw), { parsedObjectCacheBytes: TINT_CHAIN_CACHE_BYTES });
  const paints: Array<PagePaint> = [];
  const budget = createBudget([document]);
  const walk = budget.run(() =>
    walkPaints(document, 0, paint => {
      paints.push(paint);
    }),
  );
  return { paints, walk, spent: budget.processedBytes.spent };
};

it('walks both draws in the inherited tint even after emptying its resource chains', () => {
  expect(walkInheritedTint(4095, 'after')).toStrictEqual(walkInheritedTint(4095, 'before'));
  const kept = walkInheritedTint(4096, 'before');
  expect(kept.walk.paints).toBe(2);
  expect(kept.spent).toBe(8_670_360);
  expect(walkInheritedTint(4096, 'after')).toStrictEqual({ ...kept, spent: kept.spent + 1 });
});

const textSource = (): Uint8Array<ArrayBuffer> => {
  const resources =
    '/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding<</BaseEncoding/WinAnsiEncoding/Differences[65/A/B/C 97/a/b]>>>>/T3 10 0 R>>';
  const content = [
    'q 30 30 140 140 re W n BT /F1 10 Tf 40 150 Td (ABC inside) Tj 0 -110 Td (and the corner) Tj ET Q',
    `q ${CURVE_CLIP} BT /F1 9 Tf 25 100 Td (left edge text) Tj 60 0 Td (middle) Tj 0 70 Td (top right corner) Tj ET`,
    '0.8 g 90 95 40 15 re f BT /T3 14 Tf 60 60 Td (ab) Tj ET Q',
  ].join(' ');
  return onePage(resources, content, [
    {
      number: 10,
      body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 11 0 R/b 12 0 R>>/Encoding<</Differences[97/a/b]>>/FirstChar 97/LastChar 98/Widths[1000 1000]/Resources<<>>/ToUnicode 13 0 R>>',
    },
    { number: 11, body: streamBody('', '1000 0 0 0 800 700 d1 0 0 800 700 re f') },
    { number: 12, body: streamBody('', '1000 0 0 0 600 700 d1 0 0 m 600 0 l 300 700 l f') },
    {
      number: 13,
      body: streamBody(
        '',
        '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /T3 def 1 begincodespacerange <00> <FF> endcodespacerange 2 beginbfchar <61> <0078> <62> <0079> endbfchar endcmap CMapName currentdict /CMap defineresource pop end end',
      ),
    },
  ]);
};

// A file with a cross-reference stream whose object stream 90 holds objects 20 and 21, beside a stream object 22.
const objectsSource = (): Uint8Array<ArrayBuffer> =>
  onePage('', FILL, [{ number: 22, body: flate('/Kind/Data', latin1Bytes('stream data '.repeat(40))) }], 'stream', [
    { number: 20, body: `<</Kind/Member/Values[${Array.from({ length: 40 }, (_, index) => String(index * 3)).join(' ')}]/Name(member twenty)>>` },
    { number: 21, body: '<</Kind/Other/Next 20 0 R>>' },
  ]);

// A file with a cross-reference stream whose Flate object streams 90 and 91 hold objects 20 and 21, each a dictionary of 40 integers.
const twoObjectStreamsSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'stream',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
      ],
      objectStreams: [90, 91].map((number, index) => ({
        number,
        members: [{ number: 20 + index, body: `<</Values[${Array.from({ length: 40 }, (_, value) => String(value * (index + 2))).join(' ')}]>>` }],
        encoding: 'flate' as const,
      })),
    },
  ]).bytes;

// ISO 32000-1:2008, 7.4.4: LZW codes of 9 bits, one literal per byte after a clear code, ended by EOD.
const lzwLiterals = (bytes: Uint8Array): Uint8Array => {
  const codes = [256, ...bytes, 257];
  const bits = codes.map(code => code.toString(2).padStart(9, '0')).join('');
  return Uint8Array.from({ length: Math.ceil(bits.length / 8) }, (_, index) => Number.parseInt(bits.slice(index * 8, index * 8 + 8).padEnd(8, '0'), 2));
};

// ISO 32000-1:2008, 7.4.3: each group of four bytes as five base-85 digits, `z` for four zeros, a partial last group, and the end marker.
const ascii85 = (bytes: Uint8Array): string => {
  let text = '';
  for (let offset = 0; offset < bytes.length; offset += 4) {
    const group = bytes.subarray(offset, offset + 4);
    const padded = [...group, 0, 0, 0].slice(0, 4);
    let value = padded.reduce((sum, byte) => sum * 256 + byte, 0);
    if (group.length === 4 && value === 0) {
      text += 'z';
      continue;
    }
    const digits = Array.from({ length: 5 }, () => {
      const digit = value % 85;
      value = Math.floor(value / 85);
      return String.fromCodePoint(digit + 33);
    }).toReversed();
    text += digits.slice(0, group.length + 1).join('');
  }
  return `${text}~>`;
};

// ISO 32000-1:2008, 7.4.5: a literal run of the first bytes, a repeat run, and EOD.
const runLength = (literal: Uint8Array, repeated: number, count: number): Uint8Array =>
  Uint8Array.of(literal.length - 1, ...literal, 257 - count, repeated, 128);

const PAYLOAD = latin1Bytes(Array.from({ length: 60 }, (_, index) => `line ${String(index)} of the payload; `).join(''));

// Rows of four bytes, each led by PNG filter type 2, Up (ISO 32000-1:2008, 7.4.4.4).
const upRows = Uint8Array.from({ length: 40 }, (_, index) => (index % 5 === 0 ? 2 : index % 7));

const FILTERS = {
  none: 10,
  flate: 11,
  flatePng: 12,
  lzw: 13,
  lzwTiff: 14,
  asciiHex: 15,
  ascii85: 16,
  runLength: 17,
  chain: 18,
  crypt: 19,
} as const satisfies Record<string, number>;

const filtersSource = (): Uint8Array<ArrayBuffer> =>
  onePage('', FILL, [
    { number: FILTERS.none, body: streamBody('', latin1Text(PAYLOAD)) },
    { number: FILTERS.flate, body: flate('', PAYLOAD) },
    { number: FILTERS.flatePng, body: flate('/DecodeParms<</Predictor 12/Columns 4>>', upRows) },
    { number: FILTERS.lzw, body: streamBody('/Filter/LZWDecode', latin1Text(lzwLiterals(PAYLOAD.subarray(0, 200)))) },
    { number: FILTERS.lzwTiff, body: streamBody('/Filter/LZWDecode/DecodeParms<</Predictor 2/Columns 4>>', latin1Text(lzwLiterals(PAYLOAD.subarray(0, 64)))) },
    { number: FILTERS.asciiHex, body: streamBody('/Filter/ASCIIHexDecode', `${PAYLOAD.toHex()}>`) },
    { number: FILTERS.ascii85, body: streamBody('/Filter/ASCII85Decode', ascii85(PAYLOAD)) },
    { number: FILTERS.runLength, body: streamBody('/Filter/RunLengthDecode', latin1Text(runLength(PAYLOAD.subarray(0, 100), 0x2a, 120))) },
    { number: FILTERS.chain, body: streamBody('/Filter[/ASCIIHexDecode/FlateDecode]', `${deflateZlib(PAYLOAD).toHex()}>`) },
    // ISO 32000-1:2008, 7.4.10: the Identity crypt filter passes the data through unchanged.
    { number: FILTERS.crypt, body: streamBody('/Filter[/Crypt/FlateDecode]/DecodeParms[<</Name/Identity>>null]', latin1Text(deflateZlib(PAYLOAD))) },
  ]);

// A stream whose Filter and DecodeParms are arrays of two items, the second filter's name of 40 bytes naming none.
const unknownFilterSource = (): Uint8Array<ArrayBuffer> =>
  onePage('', FILL, [{ number: 10, body: streamBody(`/Filter[/ASCIIHexDecode/${'Unknown'.padEnd(40, 'x')}]/DecodeParms[null null]`, '00>') }]);

// A stream whose two filters name one indirect parameter dictionary, which holds an array of two numbers and a dictionary beside its predictor.
const sharedParametersSource = (): Uint8Array<ArrayBuffer> =>
  onePage('', FILL, [
    { number: 10, body: streamBody('/Filter[/ASCIIHexDecode/RunLengthDecode]/DecodeParms[11 0 R 11 0 R]', '80>') },
    { number: 11, body: '<</Predictor 1/Private[1 2<</K 3>>]>>' },
  ]);

// The same stream with a string of 300 bytes and a null in its parameter dictionary.
const parameterStringSource = (): Uint8Array<ArrayBuffer> =>
  onePage('', FILL, [
    { number: 10, body: streamBody('/Filter[/ASCIIHexDecode/RunLengthDecode]/DecodeParms[11 0 R 11 0 R]', '80>') },
    { number: 11, body: `<</Predictor 1/Absent null/Private(${'x'.repeat(300)})>>` },
  ]);

// Two pages of one content, which draws form /F, whose Resources, given for each, name one indirect space of one and of three components /Z; form 9, whose data is given and which takes the page's Resources, and Type 3 fonts 6 and 7, which share the glyph procedure of CharProcs 8 and name each space.
const namedSpacesSource = (resources: readonly [string, string], data: string): Uint8Array<ArrayBuffer> => {
  const type3 =
    '/Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs 8 0 R/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1]';
  return buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2/MediaBox[0 0 200 200]>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/Contents 5 0 R/Resources<</ColorSpace<</Z 12 0 R>>${resources[0]}>>>>` },
        { number: 4, body: `<</Type/Page/Parent 2 0 R/Contents 5 0 R/Resources<</ColorSpace<</Z 13 0 R>>${resources[1]}>>>>` },
        { number: 5, body: streamBody('', '/F Do') },
        { number: 6, body: `<<${type3}/Resources<</ColorSpace<</Z 12 0 R>>>>>>` },
        { number: 7, body: `<<${type3}/Resources<</ColorSpace<</Z 13 0 R>>>>>>` },
        { number: 8, body: '<</a 10 0 R>>' },
        { number: 9, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]', data) },
        { number: 10, body: streamBody('', `1 0 d0 ${data}`) },
        { number: 12, body: '/DeviceGray' },
        { number: 13, body: '/DeviceRGB' },
      ],
    },
  ]).bytes;
};

// Two pages of one content, which draws form /F, whose Resources give /Z one component and three and name one dictionary of graphics states. The form and the group of the alpha mask it selects have no Resources and each paint an image in /Z that ends alike with both. The first page has an annotation.
const sharedMaskSource = (): Uint8Array<ArrayBuffer> => {
  const image = 'BI /W 1 /H 1 /BPC 8 /CS /Z ID abc EI';
  const annotation = '/Annots[<</Type/Annot/Subtype/Square/Rect[0 0 1 1]/AP<</N 9 0 R>>>>]';
  return buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2/MediaBox[0 0 200 200]>>' },
        ...['DeviceGray', 'DeviceRGB'].map((space, index) => ({
          number: 3 + index,
          body: `<</Type/Page/Parent 2 0 R/Contents 5 0 R/Resources<</ColorSpace<</Z/${space}>>/XObject<</F 6 0 R>>/ExtGState 7 0 R>>${index === 0 ? annotation : ''}>>`,
        })),
        { number: 5, body: streamBody('', '/F Do') },
        { number: 6, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]', `${image} /G gs 0 0 1 1 re f`) },
        { number: 7, body: '<</G<</SMask<</S/Alpha/G 8 0 R>>>>>>' },
        { number: 8, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Group<</S/Transparency/CS/DeviceRGB>>', `${image} 0 0 1 1 re f`) },
        { number: 9, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]', '0 0 1 1 re f') },
      ],
    },
  ]).bytes;
};

// Two pages that name a Type 3 font without Resources, whose glyphs draw the XObject /I, a form on the first page and an image on the second, and paint an image in /Z, which the first page's one component does not let be read.
const inheritingGlyphsSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2/MediaBox[0 0 200 200]>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/Resources<</ColorSpace<</Z/DeviceGray>>/XObject<</I 9 0 R>>/Font<</T 6 0 R>>>>>>' },
        { number: 4, body: '<</Type/Page/Parent 2 0 R/Resources<</ColorSpace<</Z/DeviceRGB>>/XObject<</I 10 0 R>>/Font<</T 6 0 R>>>>>>' },
        {
          number: 6,
          body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</a 7 0 R/b 8 0 R>>/Encoding<</Differences[97/a/b]>>/FirstChar 97/LastChar 98/Widths[1 1]>>',
        },
        { number: 7, body: streamBody('', '1 0 d0 /I Do') },
        { number: 8, body: streamBody('', '1 0 d0 BI /W 4 /H 1 /BPC 8 /CS /Z ID abcd EI<ggg>\nEI') },
        { number: 9, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]', '0 0 1 1 re f') },
        { number: 10, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray', 'A') },
      ],
    },
  ]).bytes;

// A file with a cross-reference stream whose object stream 90, whose Filter is an array of the Identity crypt filter alone (ISO 32000-1:2008, 7.4.10), holds objects 20 and 21.
const arrayFilterObjectStreamSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'stream',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
      ],
      objectStreams: [
        {
          number: 90,
          dictionary: '/Filter[/Crypt]',
          members: [
            { number: 20, body: '(first)' },
            { number: 21, body: '(second)' },
          ],
        },
      ],
    },
  ]).bytes;

// A FlateDecode stream whose TIFF predictor declares no colour component, which ISO 32000-1:2008, 7.4.4.3, Table 8 does not allow.
const refusedPredictorSource = (): Uint8Array<ArrayBuffer> =>
  onePage('', FILL, [{ number: 10, body: flate('/DecodeParms<</Predictor 2/Colors 0>>', PAYLOAD) }]);

// A Flate DeviceRGB image of 128 by 128 samples with a PNG predictor (ISO 32000-1:2008, 7.4.4.4), each row tagged None, whose rows, which decoding charges 98,432 bytes for, cost more to read than loading the file does.
const imageRowsSource = (): Uint8Array<ArrayBuffer> =>
  onePage('', FILL, [
    {
      number: 10,
      body: flate(
        '/Type/XObject/Subtype/Image/Width 128/Height 128/ColorSpace/DeviceRGB/BitsPerComponent 8/DecodeParms<</Predictor 15/Colors 3/Columns 128>>',
        Uint8Array.from({ length: 128 * 385 }, (_, index) => (index % 385 === 0 ? 0 : (index * 31 + Math.floor(index / 385) * 7) % 256)),
      ),
    },
  ]);

// Two DeviceGray images of 128 by 128 samples whose data runs 4,096 bytes past the last row, object 10 unfiltered and object 11 behind the Identity crypt filter alone, which passes the data through unchanged (ISO 32000-1:2008, 7.4.10): a read of their rows decodes nothing, and is charged the encoded data once, trailing bytes included.
const unfilteredImageRowsSource = (): Uint8Array<ArrayBuffer> => {
  const data = latin1Text(Uint8Array.from({ length: 128 * 128 + 4096 }, (_, index) => (index * 37 + Math.floor(index / 128) * 11) % 256));
  const image = '/Type/XObject/Subtype/Image/Width 128/Height 128/ColorSpace/DeviceGray/BitsPerComponent 8';
  return onePage('', FILL, [
    { number: 10, body: streamBody(image, data) },
    { number: 11, body: streamBody(`${image}/Filter/Crypt`, data) },
  ]);
};

// A page that draws object 11, and two DeviceGray images of 100 by 100 samples whose PNG predictor (ISO 32000-1:2008, 7.4.4.4) meets a first row tagged 5, which no PNG filter type is, before 1 MiB of zeros: object 10 behind FlateDecode, and object 11 behind two FlateDecode filters, the predictor on the second.
// Object 12 is a DeviceGray image of one sample behind FlateDecode and two ASCIIHexDecode filters, the middle of which outputs a chunk of 65,536 bytes that the last fails on at its first byte, G, and then reads a MiB of spaces before its own error.
// Object 13 is a DeviceGray image of 1 by 2 samples behind FlateDecode and ASCIIHexDecode, whose inflated data is one byte's digits and the EOD marker, followed by a MiB of spaces, so that the ASCIIHexDecode filter ends before its second row.
const failedPredictorImageSource = (): Uint8Array<ArrayBuffer> => {
  const inflated = new Uint8Array(1_048_577);
  inflated[0] = 5;
  const image = '/Type/XObject/Subtype/Image/Width 100/Height 100/ColorSpace/DeviceGray/BitsPerComponent 8';
  return onePage('/XObject<</Im 11 0 R>>', 'q 100 0 0 100 0 0 cm /Im Do Q', [
    { number: 10, body: flate(`${image}/DecodeParms<</Predictor 12/Columns 100>>`, inflated) },
    {
      number: 11,
      body: streamBody(
        `${image}/Filter[/FlateDecode/FlateDecode]/DecodeParms[null<</Predictor 12/Columns 100>>]`,
        latin1Text(deflateZlib(deflateZlib(inflated))),
      ),
    },
    {
      number: 12,
      body: streamBody(
        '/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter[/FlateDecode/ASCIIHexDecode/ASCIIHexDecode]',
        latin1Text(deflateZlib(latin1Bytes(`47${'30'.repeat(65_535)}${' '.repeat(1_048_576)}G`))),
      ),
    },
    {
      number: 13,
      body: streamBody(
        '/Type/XObject/Subtype/Image/Width 1/Height 2/ColorSpace/DeviceGray/BitsPerComponent 8/Filter[/FlateDecode/ASCIIHexDecode]',
        latin1Text(deflateZlib(latin1Bytes(`41>${' '.repeat(1_048_576)}`))),
      ),
    },
  ]);
};

// A DeviceGray image of 256 by 256 samples behind FlateDecode then ASCIIHexDecode, whose inflated data is the 131,072 hexadecimal digits of the samples, two chunks of 65,536 bytes, so that the last row ends where the ASCIIHexDecode stage's first chunk does, then 262,144 spaces, which ASCIIHexDecode ignores (ISO 32000-1:2008, 7.4.2), and the EOD marker: the step past the last row decodes one more chunk of spaces and is refused the next.
const trailerStepImageSource = (): Uint8Array<ArrayBuffer> => {
  const samples = Uint8Array.from({ length: 65_536 }, (_, index) => (index * 37 + Math.floor(index / 256) * 11) % 256);
  return onePage('', FILL, [
    {
      number: 10,
      body: streamBody(
        '/Type/XObject/Subtype/Image/Width 256/Height 256/ColorSpace/DeviceGray/BitsPerComponent 8/Filter[/FlateDecode/ASCIIHexDecode]',
        latin1Text(deflateZlib(latin1Bytes(`${samples.toHex()}${' '.repeat(262_144)}>`))),
      ),
    },
  ]);
};

// A grey baseline JPEG of 64 by 64 samples, its DC terms about 90 above and below 128 in turn, as object 10 alone behind DCTDecode and as object 11 behind FlateDecode then DCTDecode: reading its rows charges the JPEG's own output, and for object 11 the call is charged the FlateDecode decode of its data first.
const dctImageRowsSource = (): Uint8Array<ArrayBuffer> => {
  const targets = Array.from({ length: 64 }, (_, index) => (index % 2 === 0 ? 90 : -90) + ((index * 37) % 61) - 30);
  const jpeg = dcJpeg({ width: 64, height: 64, differences: targets.map((target, index) => target - (targets[index - 1] ?? 0)) });
  const image = '/Type/XObject/Subtype/Image/Width 64/Height 64/ColorSpace/DeviceGray/BitsPerComponent 8';
  return onePage('', FILL, [
    { number: 10, body: streamBody(`${image}/Filter/DCTDecode`, latin1Text(jpeg)) },
    { number: 11, body: streamBody(`${image}/Filter[/FlateDecode/DCTDecode]`, latin1Text(deflateZlib(jpeg))) },
  ]);
};

// An unfiltered image of 2 by 2 samples of 3 components in `space`.
const rgbImage = (space: string) =>
  streamBody(`/Type/XObject/Subtype/Image/Width 2/Height 2/BitsPerComponent 8/ColorSpace${space}`, latin1Text(new Uint8Array(12)));

// Object 10 is a DeviceRGB-sized image of 2 by 2 samples in an ICCBased space whose profile, object 11, has N 3 and a Range, object 12, with an indirect item, object 13; object 14 is one in a Lab space whose dictionary, object 15, has a Range, object 16. Counting their components reads neither Range nor the Lab dictionary (ISO 32000-1:2008, 8.6.5.4, Table 65 and 8.6.5.5, Table 66).
const colorSpaceRangeImageSource = (): Uint8Array<ArrayBuffer> =>
  onePage('', FILL, [
    { number: 10, body: rgbImage('[/ICCBased 11 0 R]') },
    { number: 11, body: streamBody('/N 3/Range 12 0 R', '') },
    { number: 12, body: '[0 1 13 0 R 1 0 1]' },
    { number: 13, body: '0' },
    { number: 14, body: rgbImage('[/Lab 15 0 R]') },
    { number: 15, body: '<</WhitePoint[0.9505 1 1.089]/Range 16 0 R>>' },
    { number: 16, body: '[-50 50 -20 80]' },
  ]);

// A page whose content stream says it is 5 bytes long, where its data runs past several blocks of 1,024 bytes to its endstream.
const wrongLengthSource = (): Uint8Array<ArrayBuffer> => {
  const content = `0 0 1 rg ${'0 0 1 1 re f\n'.repeat(300)}`;
  return onePage('', '', [{ number: 4, body: `<</Length 5>>\nstream\n${content}\nendstream` }]);
};

// A page that selects twice a graphics state written directly in its resources, whose BM array names two modes no reader knows before Screen and whose dash array holds a reference, then twice a DeviceN space whose colorants are all None, filling in it.
const operatorArraysSource = (): Uint8Array<ArrayBuffer> =>
  onePage(
    '/ExtGState<</G<</BM[/Nope/Nope2/Screen/Normal]/D[[3 1 20 0 R]0]>>>>/ColorSpace<</S[/DeviceN[/None/None/None]/DeviceGray 21 0 R]>>',
    '/G gs 0 5 m 50 5 l S /G gs 0 15 m 50 15 l S /S cs 0 0 5 5 re f /S cs 0 0 5 5 re f',
    [
      { number: 20, body: '2' },
      { number: 21, body: streamBody('/FunctionType 4/Domain[0 1 0 1 0 1]/Range[0 1]', '{pop pop}') },
    ],
  );

// A page that narrows its clip twenty times, each rectangle inside the last, filling one flush with its corner after each, then crosses that clip with another rectangle and narrows both at once.
const narrowedClipsSource = (): Uint8Array<ArrayBuffer> =>
  onePage(
    '',
    `${Array.from({ length: 20 }, (_, index) => `0 0 100 ${String(100 - index)} re W n 0 0 10 10 re f`).join(' ')} 5 -5 100 50 re W n 0 0 10 10 re f 6 6 20 20 re W n 6 6 10 10 re f`,
    [],
  );

// A page that begins a path with a move that re overrides.
const overriddenMoveSource = (): Uint8Array<ArrayBuffer> => onePage('', '5 5 m 0 0 10 10 re f', []);

// A page that begins a clipping path with a line that has no current point, then fills inside the clip.
const lineWithoutPointSource = (): Uint8Array<ArrayBuffer> => onePage('', '5 5 l 0 0 100 100 re W n 0 0 10 10 re f', []);

// A page that shows text three times in a DeviceN space that names Cyan, Black by reference and None, then once in one that names a varnish before Black.
const colorantTextSource = (): Uint8Array<ArrayBuffer> =>
  onePage(
    '/Font<</F<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>/ColorSpace<</P[/DeviceN[/Cyan 20 0 R/None]/DeviceGray 21 0 R]/V[/DeviceN[/Varnish/Black/None]/DeviceGray 21 0 R]>>',
    'BT /F 10 Tf /P cs (A) Tj (A) Tj (A) Tj /V cs (A) Tj ET',
    [
      { number: 20, body: '/Black' },
      { number: 21, body: streamBody('/FunctionType 4/Domain[0 1 0 1 0 1]/Range[0 1]', '{pop pop}') },
    ],
  );

// A page with a cyan square under a triangular clip, black text over it, and a square that overprints it in a DeviceN space of Black and None under another triangular clip, which leaves the cyan plate, so that each glyph is tested against the ink below it where it erases it.
const overprintedTextSource = (): Uint8Array<ArrayBuffer> =>
  onePage(
    '/Font<</F<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>/ColorSpace<</B[/DeviceN[/Black/None/None/None]/DeviceGray 20 0 R]>>/ExtGState<</O<</op true>>>>',
    [
      'q 0 0 m 180 0 l 0 180 l h W n 1 0 0 0 k 5 5 100 100 re f Q',
      'BT /F 10 Tf 10 20 Td 0 0 0 1 k (AA) Tj ET',
      'q 0 0 m 190 0 l 0 190 l h W n /O gs /B cs 0.5 0 0 0 sc 6 6 90 90 re f Q',
    ].join(' '),
    [{ number: 20, body: streamBody('/FunctionType 4/Domain[0 1 0 1 0 1 0 1]/Range[0 1]', '{pop pop pop}') }],
  );

// A page with a cyan square under a triangular clip, an isolated group whose CS entry is an indirect object, with overprinting black text and a square beside it, and three squares that overprint it, two of them in black, under another triangular clip, so that each glyph is tested against one of the two, the third, the square in its group and the ink below the group.
const groupedTextSource = (): Uint8Array<ArrayBuffer> =>
  onePage(
    '/XObject<</G 20 0 R>>/ExtGState<</O<</op true/OPM 1>>>>',
    [
      'q 0 0 m 180 0 l 0 180 l h W n 1 0 0 0 k 5 5 100 100 re f Q /G Do',
      'q 0 0 m 190 0 l 0 190 l h W n /O gs 0 0 0 0.5 k 6 6 90 90 re f 7 7 89 89 re f 0 0.5 0 0 k 8 8 80 80 re f Q',
    ].join(' '),
    [
      {
        number: 20,
        body: streamBody(
          '/Subtype/Form/BBox[0 0 200 200]/Group<</S/Transparency/I true/CS 21 0 R>>/Resources<</Font<</F<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>/ExtGState<</O<</op true/OPM 1>>>>>>',
          'BT /F 10 Tf 10 20 Td /O gs 0 0 0 1 k (AA) Tj ET 0 0 m 195 0 l 0 195 l h W n 1 0 0 0 k 9 9 3 3 re f',
        ),
      },
      { number: 21, body: '/DeviceCMYK' },
    ],
  );

// A page that draws a form without Resources, whose content selects the Pattern space over DeviceRGB of the page's resources, which the page's own content does not select.
const sharedPatternSpaceSource = (): Uint8Array<ArrayBuffer> =>
  onePage('/XObject<</X 20 0 R>>/ColorSpace<</P[/Pattern/DeviceRGB]>>/Pattern<</T 21 0 R>>', '/X Do', [
    { number: 20, body: streamBody('/Subtype/Form/BBox[0 0 100 100]', '/P cs 1 0 0 /T scn 0 0 50 50 re f') },
    { number: 21, body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '0 0 3 3 re f') },
  ]);

// A page whose content stream says it is 5 bytes long, followed by object 5, a string of 3,000 bytes after the last endstream keyword, which the first search for that keyword reads backward from the end of the file.
const afterLastEndstreamSource = (): Uint8Array<ArrayBuffer> =>
  onePage('', '', [
    { number: 4, body: '<</Length 5>>\nstream\n0 0 1 rg 0 0 1 1 re f\nendstream' },
    { number: 5, body: `(${'x'.repeat(3000)})` },
  ]);

// A page whose content stream says it is 5 bytes long, where its data holds an endstream keyword in a comment followed by 2,000 spaces, which the search reads to see whether endobj follows, before the endstream that ends it.
const blankRunSource = (): Uint8Array<ArrayBuffer> =>
  onePage('', '', [{ number: 4, body: `<</Length 5>>\nstream\n0 0 1 rg % endstream${' '.repeat(2000)}\n0 0 1 1 re f\nendstream` }]);

// A page whose content stream has 900 spaces between the keyword stream and its end-of-line marker.
const keywordBlanksSource = (): Uint8Array<ArrayBuffer> =>
  onePage('', '', [{ number: 4, body: `<</Length 25>>\nstream${' '.repeat(900)}\n0 0 1 rg 0 0 10 10 re f \nendstream` }]);

// A page whose content stream has no endobj before the next object.
const missingEndobjSource = (): Uint8Array<ArrayBuffer> => onePage('', '', [{ number: 4, body: `${streamBody('', FILL)}\n5 0 obj\n<<>>` }]);

// A page beside an unfiltered stream 22 of 10,000 bytes, whose data runs across three pages of a source read in pages of 4,096 bytes.
const pagedStreamSource = (): Uint8Array<ArrayBuffer> =>
  onePage('', FILL, [{ number: 22, body: streamBody('/Kind/Data', 'paged data '.repeat(1000).slice(0, 10_000)) }]);

// `paintsSource` after 3,000 bytes of junk, so that loading searches for its header past the first 1,024 bytes.
const junkBeforeHeaderSource = (): Uint8Array<ArrayBuffer> => latin1Bytes(`${'x'.repeat(3000)}${latin1Text(paintsSource())}`);

// `paintsSource` followed by a comment of 5,000 bytes, so that loading searches for startxref before the last 4,096 bytes.
const startxrefBeforeTailSource = (): Uint8Array<ArrayBuffer> => latin1Bytes(`${latin1Text(paintsSource())}%${'x'.repeat(4999)}`);

// `paintsSource` with 70,000 bytes of white space, the six bytes of ISO 32000-1:2008, 7.2.2, Table 1 in turn, inserted where startxref points, before the keyword xref, so that loading skips them to reach the section and the objects keep their offsets.
const blankBeforeSectionSource = (): Uint8Array<ArrayBuffer> => {
  const text = latin1Text(paintsSource());
  const at = Number(/startxref\n(\d+)\n/u.exec(text)?.[1]);
  return latin1Bytes(`${text.slice(0, at)}${'\u0000\t\n\f\r '.repeat(11_667).slice(0, 70_000)}${text.slice(at)}`);
};

// `paintsSource` with a letter between 40 and 20 NUL bytes inserted before the keyword xref and startxref pointing at the letter, so that loading corrects startxref past the candidates in the white space before it reaches the section.
const correctedAcrossBlanksSource = (): Uint8Array<ArrayBuffer> => {
  const text = latin1Text(paintsSource());
  const at = Number(/startxref\n(\d+)\n/u.exec(text)?.[1]);
  return latin1Bytes(
    `${text.slice(0, at)}${'\u0000'.repeat(40)}z${'\u0000'.repeat(20)}${text.slice(at)}`.replace(/startxref\n\d+\n/u, `startxref\n${String(at + 40)}\n`),
  );
};

// A page beside stream 22, whose ASCIIHexDecode data, the hexadecimal digits of 5,000 bytes and its EOD marker, runs across three pages of a source read in pages of 4,096 bytes.
const pagedFilteredSource = (): Uint8Array<ArrayBuffer> =>
  onePage('', FILL, [{ number: 22, body: streamBody('/Filter/ASCIIHexDecode', `${'7061676564'.repeat(1000)}>`) }]);

// A grey baseline JPEG of 512 by 800 samples, its DC terms about 90 above and below 128 in turn, drawn onto 40 by 30 pixels: its data, object 10, runs across three pages of a source read in pages of 4,096 bytes, its entropy-coded data starting in the first.
const pagedJpegSource = (): Uint8Array<ArrayBuffer> => {
  const targets = Array.from({ length: 64 * 100 }, (_, index) => (index % 2 === 0 ? 90 : -90) + ((index * 37) % 61) - 30);
  return renderSource('/XObject<</Im 10 0 R>>', 'q 40 0 0 30 0 0 cm /Im Do Q', [
    imageObject(
      '/Width 512/Height 800/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/DCTDecode',
      dcJpeg({ width: 512, height: 800, differences: targets.map((target, index) => target - (targets[index - 1] ?? 0)) }),
    ),
  ]);
};

// A page whose unfiltered content stream, 820 fills of a square of 100 pixels, runs across four pages of a source read in pages of 4,096 bytes.
const pagedContentSource = (): Uint8Array<ArrayBuffer> => renderSource('', `${FILL}\n`.repeat(820));

// A page whose content stream, object 4, declares a Length of 10 and fills a square and draws object 10, an unfiltered grey image of 100 by 100 samples whose data runs across three pages of a source read in pages of 4,096 bytes; a string of 5,000 bytes, object 11, follows it, so that a load reads none of the data's second page.
const refusedReadSource = (): Uint8Array<ArrayBuffer> => {
  const text = latin1Text(
    renderSource('/XObject<</Im 10 0 R>>', `${FILL} q 40 0 0 30 0 0 cm /Im Do Q`, [
      imageObject(
        '/Width 100/Height 100/ColorSpace/DeviceGray/BitsPerComponent 8',
        Uint8Array.from({ length: 10_000 }, (_, index) => (index * 37) % 251),
      ),
      { number: 11, body: `(${'p'.repeat(5000)})` },
    ]),
  );
  return latin1Bytes(text.replace(/\/Length \d+/u, '/Length 10'));
};

// A page with a cross-reference stream whose content sets ExtGState 20, a member of Flate object stream 90, fills a square and draws object 10, an unfiltered grey image of 100 by 100 samples whose data runs across three pages of a source read in pages of 4,096 bytes; a string of 5,000 bytes, object 11, follows it, so that a load reads none of the data's second page.
const spareStreamSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'stream',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 40 30]/Resources<</ExtGState<</GS 20 0 R>>/XObject<</Im 10 0 R>>>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', `/GS gs ${FILL} q 40 0 0 30 0 0 cm /Im Do Q`) },
        imageObject(
          '/Width 100/Height 100/ColorSpace/DeviceGray/BitsPerComponent 8',
          Uint8Array.from({ length: 10_000 }, (_, index) => (index * 37) % 251),
        ),
        { number: 11, body: `(${'p'.repeat(5000)})` },
      ],
      objectStreams: [{ number: 90, members: [{ number: 20, body: '<</Type/ExtGState/ca 0.5>>' }], encoding: 'flate' }],
    },
  ]).bytes;

// A page beside object 22, a dictionary whose literal string of 10,000 bytes runs from the first page of a source read in pages of 4,096 bytes across the second into the third; the second holds no header nor cross-reference data, so a load does not read it.
const pagedParseSource = (): Uint8Array<ArrayBuffer> => onePage('', FILL, [{ number: 22, body: `<</Pad (${'p'.repeat(10_000)})>>` }]);

// A PDF 1.7 file whose catalog Version 2.0 is the indirect object 9 and whose page marks content with group 20, named by `name`, by default a string marked as UTF-8.
const selfPlacementVersionSource = (name = '<EFBBBF41>'): Uint8Array<ArrayBuffer> =>
  buildPdf(
    [
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R/Version 9 0 R/OCProperties<</OCGs[20 0 R]/D<<>>>>>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</Properties<</L 20 0 R>>>>/Contents 4 0 R>>' },
          { number: 4, body: streamBody('', '/OC /L BDC 0 0 1 1 re f EMC') },
          { number: 9, body: '/2.0' },
          { number: 20, body: `<</Type/OCG/Name${name}>>` },
        ],
      },
    ],
    { header: '%PDF-1.7' },
  ).bytes;

// A page drawing in group A beside a group B it does not reach, which the default configuration turns off, and an Order that nests B under A inside a labelled collection, both of which optionalContent 'merge-all' reads and copies.
const mergeAllSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[20 0 R 21 0 R]/D<</OFF[21 0 R]/Order[[(Template) 20 0 R[21 0 R]]]>>>>>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</Properties<</A 20 0 R>>>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', '/OC /A BDC 0 0 1 1 re f EMC') },
        { number: 20, body: '<</Type/OCG/Name(A)>>' },
        { number: 21, body: '<</Type/OCG/Name(B)>>' },
      ],
    },
  ]).bytes;

// A page whose `contents` stream objects 4 onwards draw in group A, which the default configuration turns off, and group B, beside form 30, which fills in A, for a placement that selects A.
const selectionSource = (contents: ReadonlyArray<string>): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[20 0 R 21 0 R]/D<</OFF[20 0 R]>>>>>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</Properties<</A 20 0 R/B 21 0 R>>/XObject<</Fm 30 0 R>>>>/Contents[${contents.map((_, index) => `${String(4 + index)} 0 R`).join(' ')}]>>`,
        },
        ...contents.map((content, index) => ({ number: 4 + index, body: streamBody('', content) })),
        { number: 20, body: '<</Type/OCG/Name(A)>>' },
        { number: 21, body: '<</Type/OCG/Name(B)>>' },
        {
          number: 30,
          body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</Properties<</A 20 0 R>>>>', '/OC /A BDC 0 0 1 1 re f EMC 0 g 2 2 1 1 re f'),
        },
      ],
    },
  ]).bytes;

// Type 3 font `index` of the chain, whose Resources are object 100 plus `index`.
const chainFont = (index: number): string =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</A 9 0 R>>/Encoding<</Type/Encoding/Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[1000]/Resources ${String(100 + index)} 0 R>>`;
// A page showing text in the first of `links` Type 3 fonts written directly, the Resources of each, object 100 plus its index, holding the next in its Font category and a property list no procedure names, and those of the last an indexed colour space; with `pruned` 'deepest' only the last hold the property list. The one procedure, object 9, only selects the next font. A placement under a selection writes the copies of those Resources inside one another, down to the colour space array 4 + 3 * `links` levels deep.
const fontChainSource = (links: number, pruned: 'every' | 'deepest' = 'every'): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</Font<</F0 ${chainFont(0)}>>>>/Contents 4 0 R>>` },
        { number: 4, body: streamBody('', 'BT /F0 8 Tf 0 0 1 rg 10 10 Td (A) Tj ET') },
        { number: 9, body: streamBody('', '1000 0 d0 BT /F0 1 Tf ET') },
        ...Array.from({ length: links }, (_, index) => ({
          number: 100 + index,
          body:
            index + 1 < links
              ? `<</Font<</F0 ${chainFont(index + 1)}>>${pruned === 'every' ? '/Properties<</X<<>>>>' : ''}>>`
              : '<</ColorSpace<</CS[/Indexed/DeviceRGB 0<000000>]>>/Properties<</X<<>>>>>>',
        })),
      ],
    },
  ]).bytes;

// A page whose two graphics states name one BM array, whose two Type 0 fonts name one array of descendant fonts and whose two groups, one of them with two intents, name one string, in a document whose radio groups and usage applications name one array of those groups twice and that lists one output intent twice.
const sharedPlacementSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        {
          number: 1,
          body: '<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[20 0 R 21 0 R]/D<</RBGroups[25 0 R 25 0 R]/AS[<</Event/Print/Category[/Print]/OCGs 25 0 R>><</Event/Print/Category[/Print]/OCGs 25 0 R>>]>>>>/OutputIntents[24 0 R 24 0 R]>>',
        },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</ExtGState<</G<</BM 7 0 R>>/H<</BM 7 0 R>>>>/Font<</F 8 0 R/K 9 0 R>>/Properties<</A 20 0 R/B 21 0 R>>>>>>',
        },
        { number: 7, body: '[/Normal/Compatible/Normal]' },
        { number: 8, body: '<</Type/Font/Subtype/Type0/BaseFont/F/DescendantFonts 10 0 R>>' },
        { number: 9, body: '<</Type/Font/Subtype/Type0/BaseFont/F/DescendantFonts 10 0 R>>' },
        { number: 10, body: '[11 0 R]' },
        { number: 11, body: '<</Type/Font/Subtype/CIDFontType0/BaseFont/F>>' },
        { number: 20, body: '<</Type/OCG/Name 23 0 R/Intent[/View/Design]>>' },
        { number: 21, body: '<</Type/OCG/Name 23 0 R>>' },
        { number: 23, body: '(Shared)' },
        { number: 24, body: '<</S/GTS_PDFX/OutputConditionIdentifier(FOGRA39)>>' },
        { number: 25, body: '[20 0 R 21 0 R]' },
      ],
    },
  ]).bytes;

// A page painting tiling pattern 6, copied unfiltered, whose content selects G and H of the four names its Resources give graphics state 7, which holds a Type 3 font whose Resources lose a property list, for a placement under a selection.
const selectionSharedStateSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</Pattern<</P 6 0 R>>>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', '/Pattern cs /P scn 0 0 100 100 re f') },
        {
          number: 6,
          body: streamBody(
            '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 9 9]/XStep 9/YStep 9/Resources<</ExtGState<</G 7 0 R/H 7 0 R/I 7 0 R/J 7 0 R>>>>',
            '/G gs /H gs 0 0 5 5 re f',
          ),
        },
        { number: 7, body: `<</LW 1/Font[${chainFont(0)} 1]>>` },
        { number: 9, body: streamBody('', '1000 0 d0') },
        { number: 100, body: '<</Properties<</X<<>>>>>>' },
      ],
    },
  ]).bytes;

// A page painting tiling patterns 5 and 6, copied unfiltered, whose Resources name one Font dictionary, 7, each selecting one of its two Type 3 fonts, which lose a property list, and drawing forms 20 and 21, which draw forms 23 and 24 through one XObject dictionary, 22, and name a graphics state they lack, for a placement under a selection.
const selectionSharedCategoriesSource = (): Uint8Array<ArrayBuffer> => {
  const tiling = '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 9 9]/XStep 9/YStep 9/Resources<</Font 7 0 R>>';
  const form = '/Type/XObject/Subtype/Form/BBox[0 0 200 200]';
  return buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</Pattern<</P 5 0 R/Q 6 0 R>>/XObject<</F 20 0 R/G 21 0 R>>>>/Contents 4 0 R>>',
        },
        { number: 4, body: streamBody('', '/Pattern cs /P scn 0 0 90 90 re f /Q scn 0 100 90 90 re f /F Do /G Do') },
        { number: 5, body: streamBody(tiling, '/K 1 Tf 0 0 5 5 re f') },
        { number: 6, body: streamBody(tiling, '/L 1 Tf 0 0 7 7 re f') },
        { number: 7, body: `<</K ${chainFont(0)}/L ${chainFont(1)}>>` },
        { number: 9, body: streamBody('', '1000 0 d0') },
        { number: 20, body: streamBody(`${form}/Resources<</XObject 22 0 R>>`, '/Missing gs /D Do') },
        { number: 21, body: streamBody(`${form}/Resources<</XObject 22 0 R>>`, '/Missing gs /E Do') },
        { number: 22, body: '<</D 23 0 R/E 24 0 R>>' },
        { number: 23, body: streamBody(`${form}/Resources<<>>`, '100 0 30 40 re f') },
        { number: 24, body: streamBody(`${form}/Resources<<>>`, '100 100 50 60 re f') },
        { number: 100, body: '<</Properties<</X<<>>>>>>' },
        { number: 101, body: '<</Properties<</X<<>>>>>>' },
      ],
    },
  ]).bytes;
};

// A page drawing an image that group 20 hides, through an XObject dictionary of its own, whose alternate images are one that group 20 hides, one without a group and two that group 21 shows, for a placement that selects group 21.
const selectionAlternatesSource = (): Uint8Array<ArrayBuffer> => {
  const image = '/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/ASCIIHexDecode';
  return buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[20 0 R 21 0 R]/D<<>>>>>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</XObject 5 0 R>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', '/Im Do') },
        { number: 5, body: '<</Im 6 0 R>>' },
        {
          number: 6,
          body: streamBody(
            `${image}/OC 20 0 R/Alternates[<</Image 7 0 R/OC 20 0 R>><</Image 7 0 R>><</Image 8 0 R/OC 21 0 R>><</Image 7 0 R/OC 21 0 R>>]`,
            '40>',
          ),
        },
        { number: 7, body: streamBody(image, '80>') },
        { number: 8, body: streamBody(`${image}/OC 21 0 R`, 'C0>') },
        { number: 20, body: '<</Type/OCG/Name(Off)>>' },
        { number: 21, body: '<</Type/OCG/Name(On)>>' },
      ],
    },
  ]).bytes;
};

// A page that reaches groups A and B, whose three usage applications of different signatures name one array of both.
const sharedApplicationsSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        {
          number: 1,
          body: `<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[20 0 R 21 0 R]/D<</AS[${['View', 'Print', 'Export'].map(event => `<</Event/${event}/Category[/${event}]/OCGs 25 0 R>>`).join('')}]>>>>>>`,
        },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</Properties<</A 20 0 R/B 21 0 R>>>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', '/OC /A BDC 0 0 1 1 re f EMC') },
        { number: 20, body: '<</Type/OCG/Name(A)>>' },
        { number: 21, body: '<</Type/OCG/Name(B)>>' },
        { number: 25, body: '[20 0 R 21 0 R]' },
      ],
    },
  ]).bytes;

// A page that fills in membership dictionary 40, which lists groups A and B in OCGs and has the visibility expression 41, A and not C, whose second operand is a nested array, for a placement that selects A.
const selectionMembershipSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[20 0 R 21 0 R 22 0 R]>>>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</Properties<</M 40 0 R>>>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', '/OC /M BDC 0 0 1 rg 0 0 10 10 re f EMC 0.5 g 40 0 10 10 re f') },
        { number: 20, body: '<</Type/OCG/Name(A)>>' },
        { number: 21, body: '<</Type/OCG/Name(B)>>' },
        { number: 22, body: '<</Type/OCG/Name(C)>>' },
        { number: 40, body: '<</Type/OCMD/OCGs[20 0 R 21 0 R]/VE 41 0 R>>' },
        { number: 41, body: '[/And 20 0 R [/Not 22 0 R]]' },
      ],
    },
  ]).bytes;

// A page beside object 22, a dictionary whose literal string of 30,000 bytes runs from the first page of a source read in pages of 4,096 bytes across six more; a load reads neither the second page nor the third.
const pagedLongParseSource = (): Uint8Array<ArrayBuffer> => onePage('', FILL, [{ number: 22, body: `<</Pad (${'p'.repeat(30_000)})>>` }]);

// A page whose unfiltered content stream shows a literal string of 20,000 bytes, which runs across five pages of a source read in pages of 4,096 bytes.
const pagedContentStringSource = (): Uint8Array<ArrayBuffer> => renderSource('', `BT (${'p'.repeat(20_000)}) Tj ET`);

// A page whose ColorSpace resources name three ICCBased streams, all Flate-compressed, one of them under two names: object 10 holds the synthetic CMYK profile under N 3, object 11, named by CS1 and CS2, the FOGRA28L profile under N 4, and object 12 the synthetic CMYK profile under N 4.
const pageProfileSource = (): Uint8Array<ArrayBuffer> =>
  onePage('/ColorSpace<</CS0[/ICCBased 10 0 R]/CS1[/ICCBased 11 0 R]/CS2[/ICCBased 11 0 R]/CS3[/ICCBased 12 0 R]>>', FILL, [
    { number: 10, body: flate('/N 3', outputProfileBytes) },
    { number: 11, body: flate('/N 4', fograBytes) },
    { number: 12, body: flate('/N 4', outputProfileBytes) },
  ]);

// Two pages that inherit from the page tree root Resources whose ColorSpace is object 4, which names an ICCBased stream holding the FOGRA28L profile under N 4 through the indirect array 10 and a CalGray space through the indirect array 11, and no stream that holds the output profile.
const sharedColorSpaceSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 5 0 R]/Count 2/Resources<</ColorSpace 4 0 R>>>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>' },
        { number: 4, body: '<</CS0 10 0 R/CS1 11 0 R>>' },
        { number: 5, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>' },
        { number: 10, body: '[/ICCBased 12 0 R]' },
        { number: 11, body: '[/CalGray<</WhitePoint[0.9505 1 1.089]>>]' },
        { number: 12, body: flate('/N 4', fograBytes) },
      ],
    },
  ]).bytes;

// A page that opens a membership dictionary whose OCGs is an indirect array and, inside it, one whose visibility expression VE is reached through a reference (ISO 32000-1:2008, 8.11.2.2, Table 99), each over a fill, so that collecting the groups of each paint reads both again.
const paintGroupsSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[20 0 R 21 0 R 22 0 R]/D<<>>>>>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</Properties<</M 40 0 R/V 42 0 R>>>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', '/OC /M BDC 0 0 10 10 re f /OC /V BDC 20 0 10 10 re f EMC EMC') },
        { number: 20, body: '<</Type/OCG/Name(A)>>' },
        { number: 21, body: '<</Type/OCG/Name(B)>>' },
        { number: 22, body: '<</Type/OCG/Name(C)>>' },
        { number: 40, body: '<</Type/OCMD/OCGs 41 0 R>>' },
        { number: 41, body: '[20 0 R 21 0 R]' },
        { number: 42, body: '<</Type/OCMD/OCGs[20 0 R]/VE 43 0 R>>' },
        { number: 43, body: '[/Or 22 0 R [/Not 21 0 R]]' },
      ],
    },
  ]).bytes;

// A page that selects twice a graphics state parameter dictionary whose OP, op and OPM entries are indirect objects (ISO 32000-1:2008, 8.4.5, Table 58), before a fill and stroke and before a fill. The dictionary is written directly in the page's resources, so no state is kept and each gs reads the three objects again for the overprint of the paints.
const overprintSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</ExtGState<</S<</Type/ExtGState/OP 21 0 R/op 22 0 R/OPM 23 0 R>>>>>>/Contents 4 0 R>>',
        },
        { number: 4, body: streamBody('', '/S gs 0 0 10 10 re B /S gs 20 0 10 10 re f') },
        { number: 21, body: 'true' },
        { number: 22, body: 'false' },
        { number: 23, body: '1' },
      ],
    },
  ]).bytes;

// A page that fills twice in a shading pattern written directly in its resources, whose ExtGState's op and OPM entries are indirect objects (ISO 32000-1:2008, 8.7.4.1, Table 76), so that each paint reads the two objects again for its overprint.
const shadingOverprintSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</Pattern<</P<</PatternType 2/Shading<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 10 0]/Function<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>>>/ExtGState<</op 21 0 R/OPM 22 0 R>>>>>>>>/Contents 4 0 R>>',
        },
        { number: 4, body: streamBody('', '/Pattern cs /P scn 0 0 10 10 re f 20 0 10 10 re f') },
        { number: 21, body: 'true' },
        { number: 22, body: '1' },
      ],
    },
  ]).bytes;

// A page that draws a form whose OC entry is a membership dictionary with an indirect OCGs (ISO 32000-1:2008, 8.11.3.3) and that clips and paints nothing, so that only its clips ask for its groups.
const clipGroupsSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[20 0 R 21 0 R]/D<<>>>>>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</XObject<</Fm 30 0 R>>>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', '/Fm Do') },
        { number: 20, body: '<</Type/OCG/Name(A)>>' },
        { number: 21, body: '<</Type/OCG/Name(B)>>' },
        { number: 30, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 50 50]/OC 40 0 R', '0 0 10 10 re W n') },
        { number: 40, body: '<</Type/OCMD/OCGs 41 0 R>>' },
        { number: 41, body: '[20 0 R 21 0 R]' },
      ],
    },
  ]).bytes;

// A file whose three optional content groups are indirect objects, one named through an indirect string, behind a default configuration with OFF, Locked and an Order whose children array follows a group and whose labelled array is reached twice.
const optionalContentSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        {
          number: 1,
          body: '<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[11 0 R 10 0 R 12 0 R]/D<</OFF[12 0 R]/Locked[10 0 R]/Order[10 0 R 20 0 R 21 0 R 21 0 R]>>>>>>',
        },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<<>>>>' },
        { number: 10, body: '<</Type/OCG/Name<FEFF767D>/Intent[/View/Design]>>' },
        { number: 11, body: '<</Type/OCG/Name(Cut)/Usage<</Print<</PrintState/OFF>>/View<</ViewState/ON>>>>>>' },
        { number: 12, body: '<</Type/OCG/Name 13 0 R>>' },
        { number: 13, body: '(Varnish)' },
        { number: 20, body: '[11 0 R]' },
        { number: 21, body: '[(Finishing)12 0 R]' },
      ],
    },
  ]).bytes;

// Two pages using three groups: the first fills under group 10, draws twice a form whose OC entry is group 11, and opens an empty sequence under a membership dictionary of groups 10 and 12; the second fills outside optional content and has a printable annotation whose OC entry is group 12.
const optionalContentPagesSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[10 0 R 11 0 R 12 0 R]/D<<>>>>>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 5 0 R]/Count 2>>' },
        {
          number: 3,
          body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</Properties<</A 10 0 R/M 20 0 R>>/XObject<</F 30 0 R>>>>/Contents 4 0 R>>',
        },
        { number: 4, body: streamBody('', '/OC /A BDC 0 0 10 10 re f EMC /F Do /F Do /OC /M BDC EMC') },
        { number: 5, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<<>>/Contents 6 0 R/Annots[40 0 R]>>' },
        { number: 6, body: streamBody('', '0 0 10 10 re f') },
        { number: 10, body: '<</Type/OCG/Name(A)>>' },
        { number: 11, body: '<</Type/OCG/Name(B)>>' },
        { number: 12, body: '<</Type/OCG/Name(C)>>' },
        { number: 20, body: '<</Type/OCMD/OCGs[10 0 R 12 0 R]/P/AnyOff>>' },
        { number: 30, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/OC 11 0 R/Resources<<>>', '0 0 10 10 re f') },
        { number: 40, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/OC 12 0 R/AP<</N 41 0 R>>>>' },
        { number: 41, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', '0 0 10 10 re f') },
      ],
    },
  ]).bytes;

// A PDF 1.7 file whose catalog Version 2.0 is the indirect object 9, which a load leaves unread.
const indirectVersionSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf(
    [
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R/Version 9 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<<>>>>' },
          { number: 9, body: '/2.0' },
        ],
      },
    ],
    { header: '%PDF-1.7' },
  ).bytes;

const PLAIN_PAGE: ReadonlyArray<TestObject> = [
  { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
  { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 100 100]>>' },
  { number: 3, body: '<</Type/Page/Parent 2 0 R/Resources<<>>>>' },
];

// A hybrid section and two later classic sections whose XRefStm entries name the same cross-reference stream (ISO 32000-1:2008, 7.5.8.4).
const sharedHybridSource = (): Uint8Array<ArrayBuffer> => {
  const sections: ReadonlyArray<TestSection> = [
    { xref: 'classic', trailer: '/Root 1 0 R', objects: PLAIN_PAGE },
    { xref: 'hybrid', trailer: '/Root 1 0 R', objects: [], objectStreams: [{ number: 10, members: [{ number: 11, body: '(member)' }] }] },
  ];
  const stream = /\/XRefStm (\d+)/u.exec(buildPdf(sections).text)?.[1] ?? '';
  const updates = [20, 21].map((number): TestSection => ({
    xref: 'classic',
    trailer: `/Root 1 0 R/XRefStm ${stream}`,
    objects: [{ number, body: '(update)' }],
  }));
  return buildPdf([...sections, ...updates]).bytes;
};

// A PDF 1.4 file of classic tables whose update adds object 5000, so that a full save writes a table with entries for the unused numbers between.
const unusedTableSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf(
    [
      { xref: 'classic', trailer: '/Root 1 0 R', objects: PLAIN_PAGE },
      { xref: 'classic', trailer: '/Root 1 0 R', objects: [{ number: 5000, body: '(far)' }] },
    ],
    { header: '%PDF-1.4' },
  ).bytes;

// A page naming three forms whose own Resources share its XObject and Font dictionaries, with two annotations that share one dictionary of three appearance states.
const sharedCategoriesSource = (): Uint8Array<ArrayBuffer> => {
  const forms = [10, 11, 12].map((number): TestObject => ({
    number,
    body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<</XObject 8 0 R/Font 9 0 R>>', ''),
  }));
  return buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        ...PLAIN_PAGE.slice(0, 2),
        { number: 3, body: '<</Type/Page/Parent 2 0 R/Resources<</XObject 8 0 R/Font 9 0 R>>/Annots[6 0 R 7 0 R]>>' },
        ...[6, 7].map(number => ({ number, body: '<</Type/Annot/Subtype/Widget/Rect[0 0 1 1]/AS/A/AP<</N 13 0 R>>>>' })),
        { number: 8, body: '<</A 10 0 R/B 11 0 R/C 12 0 R>>' },
        { number: 9, body: '<</F<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>' },
        ...forms,
        { number: 13, body: '<</A 10 0 R/B 11 0 R/C 12 0 R>>' },
      ],
    },
  ]).bytes;
};

const formNaming = (number: number, resources: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<<${resources}>>`, ''),
});

// A page and two forms that share their XObject, Pattern, Font and ColorSpace dictionaries, and a third form that shares the first beside a ColorSpace and a Shading dictionary of its own; the shared ones name an RGB image and a shading pattern.
const conversionCategoriesSource = (): Uint8Array<ArrayBuffer> => {
  const shared = '/XObject 8 0 R/Pattern 9 0 R/Font 14 0 R/ColorSpace 15 0 R';
  return buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        ...PLAIN_PAGE.slice(0, 2),
        { number: 3, body: `<</Type/Page/Parent 2 0 R/Resources<<${shared}>>>>` },
        { number: 8, body: '<</A 10 0 R/B 11 0 R/C 12 0 R/I 13 0 R>>' },
        { number: 9, body: '<</P 16 0 R>>' },
        formNaming(10, shared),
        formNaming(11, shared),
        formNaming(12, '/XObject 8 0 R/ColorSpace 18 0 R/Shading 19 0 R'),
        { number: 13, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB', 'abc') },
        { number: 14, body: '<</F<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>' },
        { number: 15, body: '<</K/DeviceCMYK>>' },
        { number: 16, body: '<</PatternType 2/Shading 17 0 R>>' },
        { number: 17, body: '<</ShadingType 2/ColorSpace/DeviceCMYK/Coords[0 0 1 0]/Function<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[1 0 0 0]/N 1>>>>' },
        { number: 18, body: '<</K/DeviceCMYK>>' },
        { number: 19, body: '<</S 17 0 R>>' },
      ],
    },
  ]).bytes;
};

// `objectsSource` with the Length of its cross-reference stream, which loading reads, replaced by the power of ten with as many digits, so that loading searches for its endstream.
const xrefLengthSource = (): Uint8Array<ArrayBuffer> => {
  const text = latin1Text(objectsSource());
  const at = text.lastIndexOf('/Length ') + '/Length '.length;
  const digits = /^\d+/u.exec(text.slice(at))?.[0] ?? '';
  return latin1Bytes(`${text.slice(0, at)}${'1'.padEnd(digits.length, '0')}${text.slice(at + digits.length)}`);
};

// Object 3 a literal string of 4,096 bytes, read under a maxObjectBytes of 1,000: the read is refused at the string's 1,001st byte and charged what it scanned up to there.
const longStringSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
        { number: 3, body: `(${'a'.repeat(4096)})` },
      ],
    },
  ]).bytes;

// Object 3 first in the file, a stream whose Length does not hold, so that the check for a linearization dictionary keeps its endstream search in the document's index, which a load under a maxHeldBytes of 1,500 drops to keep its warning, and a later read of object 3 searches and charges again.
const heldLoadSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 3, body: '<</Length 1>>\nstream\nabcdefgh\nendstream' },
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
      ],
    },
  ]).bytes;

// Object 3 a literal string of 131,072 bytes in a file held in memory, read under a maxProcessedBytes of 32,768: the read is refused at the poll 65,536 bytes into the string, before the string is allocated, and charged what it scanned up to there.
const pollStringSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
        { number: 3, body: `(${'a'.repeat(131_072)})` },
      ],
    },
  ]).bytes;

// The bytes cut into segments at one offset for each of `marks`: the end of the first occurrence of its text after the previous mark's text, plus its distance.
const segmentsAt = (bytes: Uint8Array, marks: ReadonlyArray<readonly [string, number]>): Array<Uint8Array> => {
  const text = latin1Text(bytes);
  const cuts: Array<number> = [];
  let from = 0;
  for (const [mark, distance] of marks) {
    from = text.indexOf(mark, from) + mark.length;
    cuts.push(from + distance);
  }
  return [0, ...cuts].map((start, index, starts) => bytes.slice(start, starts[index + 1] ?? bytes.length));
};

// A file whose startxref points past its end, so that loading reconstructs its cross-reference data from the objects it finds.
// It holds two copies each of objects 30 and 31 with the same length and their keys in the opposite order, which are equal values, with 31 nested 300 levels deep.
// It also holds stream 32, whose Length points at white space that endstream does not follow, and object stream 40, whose members 50 and 51 share one dictionary with a repeated key.
const RECOVERY_DEPTH = 300;
const recoverySource = (): Uint8Array<ArrayBuffer> => {
  const nested = `${'<</K '.repeat(RECOVERY_DEPTH)}0${'>>'.repeat(RECOVERY_DEPTH)}`;
  const { text } = buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', FILL) },
        { number: 30, body: '<</First 1/Second(two)>>' },
        { number: 31, body: `<</A 1/Deep ${nested}>>` },
        { number: 32, body: '<</Length 3>>\nstream\nabc   def\nendstream' },
        { number: 40, body: streamBody('/Type/ObjStm/N 2/First 10', '50 0 51 0 <</Kind 1/Kind 2>>') },
        { number: 30, body: '<</Second(two)/First 1>>' },
        { number: 31, body: `<</Deep ${nested}/A 1>>` },
      ],
    },
  ]);
  const at = text.lastIndexOf('startxref\n') + 'startxref\n'.length;
  const digits = /^\d+/u.exec(text.slice(at))?.[0] ?? '';
  return latin1Bytes(`${text.slice(0, at)}${'9'.repeat(digits.length)}${text.slice(at + digits.length)}`);
};
const recoveryOptions = { maxNesting: RECOVERY_DEPTH + 10 } as const satisfies LoadOptions;

// A file whose startxref points past its end, holding object stream 40, whose members 100 to 1099 share the span of one string and whose members 2000 and 2001 have spans of their own, so that loading reconstructs it and keeps a row for each member that parses nothing.
const recoverySharedSpansSource = (): Uint8Array<ArrayBuffer> => {
  const shared = Array.from({ length: 1000 }, (_, index) => `${String(100 + index)} 0 `).join('');
  const header = `${shared}2000 9 2001 13 `;
  const { text } = buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>' },
        { number: 40, body: streamBody(`/Type/ObjStm/N 1002/First ${String(header.length)}`, `${header}(shared) (a) (b)`) },
      ],
    },
  ]);
  const at = text.lastIndexOf('startxref\n') + 'startxref\n'.length;
  const digits = /^\d+/u.exec(text.slice(at))?.[0] ?? '';
  return latin1Bytes(`${text.slice(0, at)}${'9'.repeat(digits.length)}${text.slice(at + digits.length)}`);
};

// A page that shows an inline image whose ASCIIHexDecode filter decides where its data ends (ISO 32000-1:2008, 8.9.7).
const inlineSource = (): Uint8Array<ArrayBuffer> => onePage('', 'q 8 0 0 4 60 60 cm BI /W 2 /H 1 /CS /G /BPC 8 /F /AHx ID 10f0> EI Q', []);

// A page whose saved states hold four colour arrays of 16,379 values, 65,516 in all, which sets an array of 20 and draws form 100 at the bound of 65,536, then sets one of 21, refused with graphics-state-operands before form 101 is read.
const graphicsStateOperandsSource = (): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(
    textPdfBytes({
      pages: [
        {
          content: ('1 '.repeat(16_379) + 'sc q ').repeat(4) + '1 '.repeat(20) + 'sc /AtLimit Do ' + '1 '.repeat(21) + 'sc /PastLimit Do',
          resources: '/XObject<</AtLimit 100 0 R/PastLimit 101 0 R>>',
        },
      ],
      objects: [
        { number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<<>>', '0 0 m n') },
        { number: 101, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<<>>', '0 0 1 1 re f') },
      ],
    }),
  );

// A page that shows a in Type 3 font 10, whose glyph procedure shows A in Helvetica, then draws form 13 and shows A: three glyphs, the second of them the procedure's.
const glyphProcedureTextSource = (): Uint8Array<ArrayBuffer> =>
  onePage('/Font<</T3 10 0 R/F1 12 0 R>>/XObject<</Fm 13 0 R>>', 'BT /T3 10 Tf (a) Tj ET /Fm Do BT /F1 10 Tf (A) Tj ET', [
    {
      number: 10,
      body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 11 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<</Font<</F1 12 0 R>>>>>>',
    },
    { number: 11, body: streamBody('', '1000 0 d0 BT /F1 10 Tf (A) Tj ET') },
    { number: 12, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    { number: 13, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', '0 g 0 0 5 5 re f') },
  ]);

// A page that paints an RGB image of 4 by 4 samples, which conversion replaces with data it generates when the image is read.
const imageSource = (): Uint8Array<ArrayBuffer> =>
  onePage('/XObject<</Im 10 0 R>>', 'q 40 0 0 40 10 10 cm /Im Do Q', [
    {
      number: 10,
      body: flate(
        '/Type/XObject/Subtype/Image/Width 4/Height 4/ColorSpace/DeviceRGB/BitsPerComponent 8',
        Uint8Array.from({ length: 48 }, (_, index) => (index * 37 + 11) % 256),
      ),
    },
  ]);

// A page to place with every part placement reads outside its content: an output intent the catalog lists directly, a structure tree, an optional content configuration and two groups, a page group, a printable and a hidden annotation, Resources a second page inherits, two subset fonts with one tag, an annotation reached from the resources, and content in two streams.
const placeSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        {
          number: 1,
          body: '<</Type/Catalog/Pages 2 0 R/OutputIntents[9 0 R]/StructTreeRoot 10 0 R/OCProperties<</OCGs[20 0 R 21 0 R]/D<</OFF[21 0 R]/Order[20 0 R 21 0 R]>>>>>>',
        },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 11 0 R]/Count 2/MediaBox[0 0 140 100]/Resources 5 0 R>>' },
        {
          number: 3,
          body: '<</Type/Page/Parent 2 0 R/Resources 5 0 R/Contents[4 0 R 6 0 R]/Group<</S/Transparency/CS/DeviceRGB/K true>>/Annots[7 0 R 8 0 R]/StructParents 0>>',
        },
        { number: 4, body: streamBody('', '/OC /A BDC BT /F1 10 Tf 15 15 Td (A) Tj ET EMC') },
        { number: 5, body: '<</Font<</F1 12 0 R/F2 13 0 R>>/Properties<</A 20 0 R/B 21 0 R/N 14 0 R>>>>' },
        { number: 6, body: flate('', latin1Bytes('/OC /B BDC BT /F2 10 Tf 40 15 Td (B) Tj ET EMC /P <</MCID 0>> BDC 0 0 5 5 re f EMC')) },
        { number: 7, body: '<</Type/Annot/Subtype/Square/Rect[0 0 9 9]/F 4>>' },
        { number: 8, body: '<</Type/Annot/Subtype/Square/Rect[0 0 9 9]/F 6>>' },
        { number: 9, body: '<</Type/OutputIntent/S/GTS_PDFX/OutputConditionIdentifier(FOGRA39)>>' },
        { number: 10, body: '<</Type/StructTreeRoot/K[15 0 R]/ParentTree<</Nums[0[15 0 R]]>>>>' },
        { number: 11, body: '<</Type/Page/Parent 2 0 R>>' },
        { number: 12, body: '<</Type/Font/Subtype/Type1/BaseFont/ABCDEF+Helvetica/Encoding/WinAnsiEncoding>>' },
        { number: 13, body: '<</Type/Font/Subtype/Type1/BaseFont/ABCDEF+Times-Roman/Encoding/WinAnsiEncoding>>' },
        { number: 14, body: '<</Type/Annot/Subtype/Text/Rect[0 0 1 1]/Contents(note)>>' },
        { number: 15, body: '<</Type/StructElem/S/P/P 10 0 R/Pg 3 0 R/K 0>>' },
        { number: 20, body: '<</Type/OCG/Name(A)>>' },
        { number: 21, body: '<</Type/OCG/Name(B)>>' },
      ],
    },
  ]).bytes;

// A page whose content stream's Length holds, with 3,000 spaces between its data and its endstream, which the index reads partly in blocks.
const paddedLengthSource = (): Uint8Array<ArrayBuffer> => onePage('', '', [{ number: 4, body: `<</Length 8>>\nstream\n0 0 1 rg${' '.repeat(3000)}endstream` }]);

// A page whose Contents is an array of its content stream held in an object of its own.
const indirectContentsSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 140 100]>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/Contents 9 0 R>>' },
        { number: 4, body: streamBody('', '0 0 1 rg 0 0 10 10 re f') },
        { number: 9, body: '[4 0 R]' },
      ],
    },
  ]).bytes;

// A page with an optional content group of its own, listed in its catalog's configuration, to place a page into.
const targetSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[5 0 R]/D<</ON[5 0 R]/Order[5 0 R]>>>>>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 140 100]>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/Resources<</Properties<</T 5 0 R>>>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', `/OC /T BDC ${FILL} EMC`) },
        { number: 5, body: '<</Type/OCG/Name(T)>>' },
      ],
    },
  ]).bytes;

// Four pages, each with an indirect Resources object of its own whose ExtGState is an indirect object of its own, the first with content that restores a state it never saved and leaves one open.
const ownResourcesSource = (): Uint8Array<ArrayBuffer> => {
  const pages = [10, 20, 30, 40];
  return buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: `<</Type/Pages/Kids[${pages.map(page => `${String(page)} 0 R`).join(' ')}]/Count 4/MediaBox[0 0 140 100]>>` },
        { number: 3, body: streamBody('', `Q ${FILL} q 2 0 0 2 0 0 cm`) },
        ...pages.flatMap((page, index) => [
          { number: page, body: `<</Type/Page/Parent 2 0 R/Resources ${String(page + 1)} 0 R${index === 0 ? '/Contents 3 0 R' : ''}>>` },
          { number: page + 1, body: `<</ExtGState ${String(page + 2)} 0 R>>` },
          { number: page + 2, body: '<<>>' },
        ]),
      ],
    },
  ]).bytes;
};

// A page with indirect ExtGState resources that inherits its MediaBox from a node and has a TrimBox inside it, in a file with a form whose one field is no signature, and bytes after its end, which make it tolerated.
const toleratedFormSource = (): Uint8Array<ArrayBuffer> =>
  latin1Bytes(
    `${
      buildPdf([
        {
          xref: 'classic',
          trailer: '/Root 1 0 R',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R/AcroForm 6 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 140 100]>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/TrimBox[10 10 130 90]/Resources<</ExtGState 5 0 R>>/Contents 4 0 R>>' },
            { number: 4, body: streamBody('', FILL) },
            { number: 5, body: '<</Half<</ca 0.5>>>>' },
            { number: 6, body: '<</Fields[7 0 R]>>' },
            { number: 7, body: '<</FT/Tx/T(name)/V(value)>>' },
          ],
        },
      ]).text
    }junk\n`,
  );

// A page whose BleedBox and TrimBox are members of a Flate object stream with a wrong checksum, and whose TrimBox names object 8.
const damagedBoxSource = (): Uint8Array<ArrayBuffer> => {
  const { bytes, text } = buildPdf([
    {
      xref: 'stream',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 140 100]>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/Resources<<>>/BleedBox 6 0 R/TrimBox 7 0 R>>' },
        { number: 8, body: '90' },
      ],
      objectStreams: [
        {
          number: 20,
          members: [
            { number: 6, body: '[5 5 135 95]' },
            { number: 7, body: '[10 10 130 8 0 R]' },
          ],
          encoding: 'flate',
        },
      ],
    },
  ]);
  const checksumEnd = text.indexOf('\nendstream', text.indexOf('20 0 obj')) - 1;
  bytes[checksumEnd] = (bytes[checksumEnd] ?? 0) ^ 1;
  return bytes;
};

// Two pages: the first draws content from two streams that the files divide at different line feeds, which joined with a line feed between them are the same (ISO 32000-1:2008, 7.7.3.3, Table 30), and the second and the catalog's Lang differ between them.
const compareSource = (language: string, fill: string, parts: readonly [string, string]): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: `<</Type/Catalog/Pages 2 0 R/Lang(${language})>>` },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 6 0 R]/Count 2/MediaBox[0 0 100 100]>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/Contents[4 0 R 5 0 R]>>' },
        { number: 4, body: streamBody('', parts[0]) },
        { number: 5, body: streamBody('', parts[1]) },
        { number: 6, body: '<</Type/Page/Parent 2 0 R/Contents 7 0 R>>' },
        { number: 7, body: streamBody('', `${fill} 0 0 40 40 re f`) },
      ],
    },
  ]).bytes;

// Three pages that inherit Resources written in the page tree node, with a font, a repeated key, an indirect array, a color space behind a reference to a reference, an indirect dictionary with a repeated key, and a form that draws a form with page-piece data of two applications, and that name one PieceInfo; `value` is in the array, in the form's page-piece data and in the date of the pages'.
const compareSharedSource = (value: number): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        {
          number: 2,
          body: '<</Type/Pages/Kids[3 0 R 4 0 R 5 0 R]/Count 3/MediaBox[0 0 100 100]/Resources<</Properties<</A 6 0 R/D 7 0 R/D 7 0 R>>/ColorSpace<</C 8 0 R>>/XObject<</X 10 0 R>>/Font<</F 12 0 R>>>>>>',
        },
        ...[3, 4, 5].map(number => ({ number, body: '<</Type/Page/Parent 2 0 R/PieceInfo 13 0 R>>' })),
        { number: 6, body: `[1 2 3 4 5 ${String(value)}]` },
        { number: 7, body: '<</K 1/K 2>>' },
        { number: 8, body: '9 0 R' },
        { number: 9, body: '/DeviceGray' },
        { number: 10, body: streamBody('/Subtype/Form/BBox[0 0 1 1]/Resources<</XObject<</Y 11 0 R>>>>', '') },
        { number: 11, body: streamBody(`/Subtype/Form/BBox[0 0 1 1]/PieceInfo<</App<</V ${String(value)}>>/Other<</V 1>>>>`, '') },
        { number: 12, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
        { number: 13, body: `<</App<</LastModified(D:${String(value)})/V 1>>>>` },
      ],
    },
  ]).bytes;

// A page entry that names each of four strings and four streams of 2,000 equal bytes four times, in an order that pairs each of the first document's with each of the second's, and then a stream of 2,000 bytes; and then a page with an entry only the second document has, a form, and page-piece data with a date.
const compareAgainSource = (second: boolean): Uint8Array<ArrayBuffer> => {
  const pairs = Array.from({ length: 16 }, (_, place) => (second ? Math.floor(place / 4) : place % 4));
  const references = [...pairs.map(index => 4 + index), ...pairs.map(index => 8 + index), 12];
  return buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 13 0 R]/Count 2/MediaBox[0 0 100 100]>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/Again[${references.map(number => `${String(number)} 0 R`).join(' ')}]>>` },
        {
          number: 13,
          body: `<</Type/Page/Parent 2 0 R/Resources<</XObject<</Form 14 0 R>>>>/PieceInfo<</Application<</LastModified(D:20260102)>>>>${second ? '/OnlySecond 1' : ''}>>`,
        },
        { number: 14, body: streamBody('/Subtype/Form/BBox[0 0 1 1]', '') },
        ...[4, 5, 6, 7].map(number => ({ number, body: `(${'s'.repeat(2000)})` })),
        ...[8, 9, 10, 11, 12].map(number => ({ number, body: streamBody('', 'd'.repeat(2000)) })),
      ],
    },
  ]).bytes;
};

// Three pages of content of the same bytes in both files. The Contents of the first two pair each of six streams of 1,000 bytes with each of the other file's, which hex-encodes those of its second page, and the third repeats one stream of 1,000 bytes, or half as often one of 2,000.
const comparePairedSource = (second: boolean): Uint8Array<ArrayBuffer> => {
  const paired = (from: number): string =>
    Array.from({ length: 36 }, (_, place) => from + (second ? Math.floor(place / 6) : place % 6))
      .map(number => `${String(number)} 0 R`)
      .join(' ');
  const numbers = [0, 1, 2, 3, 4, 5];
  const thousand = 'q Q '.repeat(250);
  return buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R 5 0 R]/Count 3/MediaBox[0 0 100 100]>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/Contents[${paired(10)}]>>` },
        { number: 4, body: `<</Type/Page/Parent 2 0 R/Contents[${paired(second ? 20 : 10)}]>>` },
        { number: 5, body: `<</Type/Page/Parent 2 0 R/Contents[${(second ? '6 0 R ' : '10 0 R ').repeat(second ? 15 : 30)}]>>` },
        ...numbers.map(at => ({ number: 10 + at, body: streamBody('', thousand) })),
        ...(second
          ? [
              { number: 6, body: streamBody('', thousand + thousand) },
              ...numbers.map(at => ({ number: 20 + at, body: streamBody('/Filter/ASCIIHexDecode', `${latin1Bytes(thousand).toHex()}>`) })),
            ]
          : []),
      ],
    },
  ]).bytes;
};

// Three pages that share Resources, which hold a font and then graphics states, written in the Resources themselves or in object 12.
const compareEditedSource = (direct: boolean): Uint8Array<ArrayBuffer> => {
  const states = '<</G<</CA 1/ca 1/LW 2>>>>';
  return buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R 5 0 R]/Count 3/MediaBox[0 0 100 100]/Resources 10 0 R>>' },
        ...[3, 4, 5].map(number => ({ number, body: '<</Type/Page/Parent 2 0 R>>' })),
        { number: 10, body: `<</Font<</F 11 0 R>>/ExtGState ${direct ? states : '12 0 R'}>>` },
        { number: 11, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding<</Differences[65/A/B/C/D]>>>>' },
        { number: 12, body: states },
      ],
    },
  ]).bytes;
};

// A catalog that leads past object 4 to six objects that each lead twice to the next, the last to one that leads back to the first. Of each two values the files lead to together, one writes in place what the other refers to.
const compareSharedAfterEditSource = (second: boolean): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R/Data 10 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
        { number: 4, body: '[]' },
        { number: 5, body: '0' },
        { number: 10, body: `<</E 4 0 R/F ${second ? '<</K 11 0 R>>' : '11 0 R'}>>` },
        ...[12, 13, 14, 15, 16, 17].map(next => ({
          number: next - 1,
          body: second ? `[<</K ${String(next)} 0 R>><</K ${String(next)} 0 R>>]` : `<</K[${String(next)} 0 R ${String(next)} 0 R]>>`,
        })),
        { number: 17, body: '<</K<</K 11 0 R>>>>' },
      ],
    },
  ]).bytes;

// A page whose content stream names a filter with parameters, whose font's encoding names one glyph of 2,000 bytes eight times through a reference to a reference, and whose image is behind a DCTDecode filter with parameters and, ahead of it, ASCIIHexDecode data written as given.
const compareEncodedSource = (hex: string): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 100 100]>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/Contents 4 0 R/Resources<</Font<</F 5 0 R>>/XObject<</I 7 0 R>>>>>>' },
        { number: 4, body: streamBody('/Filter/ASCIIHexDecode/DecodeParms<</K[1 2 3 4]>>', '71>') },
        { number: 5, body: `<</Type/Font/Subtype/Type1/BaseFont/Custom/Encoding<</Differences[32 ${'6 0 R '.repeat(8)}]>>>>` },
        { number: 6, body: '8 0 R' },
        { number: 8, body: `/${'n'.repeat(2000)}` },
        { number: 7, body: streamBody('/Subtype/Image/Filter[/ASCIIHexDecode/DCTDecode]/DecodeParms[null<</ColorTransform 0>>]', hex) },
      ],
    },
  ]).bytes;

// An image of 4 by 3 grey samples, each row led by PNG filter type 2, Up (ISO 32000-1:2008, 7.4.4.4).
const pngRows = Uint8Array.of(2, 10, 20, 30, 40, 2, 5, 0, 250, 1, 2, 0, 7, 3, 9);

// A page that selects two Separation spaces in turn, four times each, whose tint transforms are indirect Type 2 functions; loaded with a small maxDecodedBytes, the walk keeps too few bytes of built transforms to hold both, so it builds each again.
const tintsSource = (): Uint8Array<ArrayBuffer> =>
  onePage(
    '/ColorSpace<</A[/Separation/Gold/DeviceCMYK 10 0 R]/B[/Separation/Silver/DeviceCMYK 11 0 R]>>',
    Array.from({ length: 4 }, () => `/A cs 0.5 scn ${FILL} /B cs 0.5 scn ${FILL}`).join(' '),
    [
      { number: 10, body: '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.2 0.8 0.1]/N 1>>' },
      { number: 11, body: '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0.1 0.1 0.1 0.3]/N 1>>' },
    ],
  );

// Two pages that share a ColorSpace dictionary: A and B, Separation spaces of one stitching tint transform that names one Type 2 function twice, which holds a string; C, a Separation space of a sampled tint transform; and D, an NChannel DeviceN space whose names, process components and Colorants are indirect. The first page fills twice and strokes once in D, and the SeparationInfo of the second names a colorant.
const sharedColorantsSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 5 0 R]/Count 2/MediaBox[0 0 100 100]/Resources<</ColorSpace 10 0 R>>>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', `/D cs ${FILL} ${FILL} /D CS 0 0 m 9 9 l S`) },
        { number: 5, body: '<</Type/Page/Parent 2 0 R/SeparationInfo<</DeviceColorant/Proof>>>>' },
        {
          number: 10,
          body: '<</A[/Separation/Gold/DeviceCMYK 20 0 R]/B[/Separation/Silver/DeviceCMYK 20 0 R]/C[/Separation/Bronze/DeviceGray 22 0 R]/D[/DeviceN 30 0 R/DeviceGray 22 0 R<</Subtype/NChannel/Process<</Components 31 0 R>>/Colorants 32 0 R>>]>>',
        },
        { number: 20, body: '<</FunctionType 3/Domain[0 1]/Functions[21 0 R 21 0 R]/Bounds[0.5]/Encode[0 1 0 1]>>' },
        { number: 21, body: `<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.2 0.8 0.1]/N 1/Note(${'n'.repeat(1000)})>>` },
        { number: 22, body: streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[2000]/BitsPerSample 8', 's'.repeat(2000)) },
        { number: 30, body: '[/Key/Varnish/White]' },
        { number: 31, body: '[/Key/Other]' },
        { number: 32, body: '<</Varnish[/Separation/Varnish/DeviceCMYK 20 0 R]/Foil[/Separation/Foil/DeviceGray 22 0 R]>>' },
      ],
    },
  ]).bytes;

// A page that selects twice a DeviceN space N of 33 components, each named by one indirect name, shows a glyph of a d1 Type 3 font that paints twice, filled in N and stroked in M, a space written apart from N with the same names, fills in a Separation space of that name, and fills with a coloured tiling pattern in a Pattern space whose family name is indirect.
const colorantNamesSource = (): Uint8Array<ArrayBuffer> =>
  onePage(
    '/ColorSpace<</N[/DeviceN 10 0 R/DeviceGray 12 0 R]/M[/DeviceN 10 0 R/DeviceGray 12 0 R]/S[/Separation 11 0 R/DeviceGray 13 0 R]/P[14 0 R]>>/Pattern<</C 15 0 R>>/Font<</T 16 0 R>>',
    `/N cs ${FILL} /N cs ${FILL} BT /T 10 Tf 2 Tr /M CS (a) Tj ET /S cs ${FILL} /P cs /C scn ${FILL}`,
    [
      { number: 10, body: `[${'11 0 R '.repeat(33)}]` },
      { number: 11, body: `/${'n'.repeat(100)}` },
      { number: 12, body: streamBody(`/FunctionType 4/Domain[${'0 1 '.repeat(33)}]/Range[0 1]`, `{ ${'pop '.repeat(32)}}`) },
      { number: 13, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ }') },
      { number: 14, body: '/Pattern' },
      { number: 15, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 2 2]/XStep 2/YStep 2/Resources<<>>', '0.5 g 0 0 1 1 re f') },
      {
        number: 16,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 17 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<<>>>>',
      },
      { number: 17, body: streamBody('', '1000 0 0 0 750 750 d1 0 0 400 400 re f 400 400 300 300 re f') },
    ],
  );

// A page that fills in four Indexed spaces, objects 10 to 13, held in turn by two Flate object streams that each also hold a string of 50,000 bytes.
const interleavedObjectStreamsSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'stream',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Contents 4 0 R/Resources<</ColorSpace<</A 10 0 R/B 11 0 R/C 12 0 R/D 13 0 R>>>>>>',
        },
        { number: 4, body: streamBody('', ['A', 'B', 'C', 'D'].map(name => `/${name} cs ${FILL}`).join(' ')) },
      ],
      objectStreams: [0, 1].map(at => ({
        number: 20 + at,
        encoding: 'flate',
        members: [
          { number: 10 + at, body: '[/Indexed/DeviceGray 0<40>]' },
          { number: 12 + at, body: '[/Indexed/DeviceGray 0<80>]' },
          { number: 30 + at, body: `(${'a'.repeat(50_000)})` },
        ],
      })),
    },
  ]).bytes;

// A page that fills in four Separation spaces, whose functions, objects 10 to 13, are held in turn by two Flate object streams.
const tintsInObjectStreamsSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'stream',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Contents 4 0 R/Resources<</ColorSpace<</A 5 0 R/B 6 0 R/C 7 0 R/D 8 0 R>>>>>>',
        },
        { number: 4, body: streamBody('', ['A', 'B', 'C', 'D'].map(name => `/${name} cs 0.3 scn ${FILL}`).join(' ')) },
        ...[0, 1, 2, 3].map(at => ({ number: 5 + at, body: `[/Separation/Spot/DeviceGray 1${String(at)} 0 R]` })),
      ],
      objectStreams: [0, 1].map(at => ({
        number: 20 + at,
        encoding: 'flate',
        members: [10, 12].map(number => ({ number: number + at, body: '<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>' })),
      })),
    },
  ]).bytes;

// 20 draws of the form Fm in the colour space resource `name`, at tint 0.7.
const longNameDraws = (name: string): string => Array.from({ length: 20 }, () => `/${name} cs 0.7 sc /Fm Do`).join(' ');

// A page of two content streams that draw one form 20 times each in a Separation space named by a long ColorSpace resource name: the first stream names 130 other names before its 65-byte name, the second uses a 128-byte name; a walk with forms once per state runs the form once for each.
const LONG_NAME_SPACE = '[/Separation/Spot/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.5 1 0]/N 1>>]';

const longNamesSource = (): Uint8Array<ArrayBuffer> => {
  const medium = `CS_${'q'.repeat(62)}`;
  const long = `CS_${'r'.repeat(125)}`;
  const space = LONG_NAME_SPACE;
  return buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</ColorSpace<</${medium} ${space}/${long} ${space}>>/XObject<</Fm 6 0 R>>>>/Contents[4 0 R 5 0 R]>>`,
        },
        { number: 4, body: streamBody('', `${Array.from({ length: 130 }, (_, index) => `/P${String(index)} zz`).join(' ')} ${longNameDraws(medium)}`) },
        { number: 5, body: streamBody('', longNameDraws(long)) },
        { number: 6, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', FILL) },
      ],
    },
  ]).bytes;
};

// A page of one content stream that names 130 other names, then draws one form 20 times in a Separation space named by a 65-byte ColorSpace resource name, past the 128 names a stream shares arrays for; a walk with forms once per state runs the form once.
const namesPastSharedSource = (): Uint8Array<ArrayBuffer> => {
  const name = `CS_${'q'.repeat(62)}`;
  const names = Array.from({ length: 130 }, (_, index) => `/P${String(index)} zz`).join(' ');
  return onePage(`/ColorSpace<</${name} ${LONG_NAME_SPACE}>>/XObject<</Fm 6 0 R>>`, `${names} ${longNameDraws(name)}`, [
    { number: 6, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', FILL) },
  ]);
};

// A page that draws one form in Separation spaces named by 17 distinct ColorSpace resource names of 65,535 bytes each, then once more in the 17th: the 16 before it occupy 1,048,560 of the 1,048,576 bytes of long names a walk with forms once per state keeps until this stream ends, so the 17th is numbered by identity and its second draw runs the form again.
const longNamesPastBoundSource = (): Uint8Array<ArrayBuffer> => {
  const names = Array.from({ length: 17 }, (_, index) => `N${String(index).padStart(2, '0')}${'q'.repeat(65_532)}`);
  const draws = [...names, names[16] ?? ''].map(name => `/${name} cs 0.7 sc /Fm Do`).join(' ');
  return onePage(`/ColorSpace<<${names.map(name => `/${name} ${LONG_NAME_SPACE}`).join('')}>>/XObject<</Fm 6 0 R>>`, draws, [
    { number: 6, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', FILL) },
  ]);
};

const deviceNComponents = (state: number, offset: number): string =>
  Array.from({ length: 32 }, (_, index) => `0.${String(1e15 + state * 997 + offset + index).slice(1)}`).join(' ');

// A page that selects 1,000 long names without drawing under them, resets the fill, then twice draws a form under 1,180 distinct 32-component fill and stroke colours.
const unusedLongNamesSource = (): Uint8Array<ArrayBuffer> => {
  const names = Array.from({ length: 1000 }, (_, index) => `L${String(index).padStart(6, '0')}${'q'.repeat(58)}`);
  const selections = names.map(name => `/${name} cs`).join(' ');
  const spaces = names.map(name => `/${name} 30 0 R`).join('') + '/DN 31 0 R';
  const draws = Array.from({ length: 1180 }, (_, state) => `/DN cs ${deviceNComponents(state, 0)} sc /DN CS ${deviceNComponents(state, 40)} SC /F Do`).join(
    ' ',
  );
  const colorants = Array.from({ length: 32 }, (_, index) => `/C${String(index)}`).join('');
  return buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 40 30]/Resources<</ColorSpace<<${spaces}>>/XObject<</F 20 0 R>>>>/Contents 5 0 R>>`,
        },
        { number: 20, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', '0 0 5 5 re f') },
        { number: 30, body: LONG_NAME_SPACE },
        { number: 31, body: `[/DeviceN[${colorants}]/DeviceCMYK 32 0 R]` },
        {
          number: 32,
          body: streamBody(`/FunctionType 4/Domain[${'0 1 '.repeat(32)}]/Range[0 1 0 1 0 1 0 1]`, `{${' pop'.repeat(32)} 0 0 0 0}`),
        },
        { number: 5, body: streamBody('', `${selections} 0 g ${draws} ${draws}`) },
      ],
    },
  ]).bytes;
};

// A page that fills in three tints of a Separation space whose tint transform is a stitching function with a Range of four outputs, over another such function, over a type 2 function.
const rangeSource = (): Uint8Array<ArrayBuffer> =>
  onePage('/ColorSpace<</R[/Separation/Ranged/DeviceCMYK 10 0 R]>>', `/R cs 0.2 scn ${FILL} 0.5 scn ${FILL} 0.7 scn ${FILL}`, [
    { number: 10, body: '<</FunctionType 3/Domain[0 1]/Range[0 1 0 1 0 1 0 1]/Functions[11 0 R]/Bounds[]/Encode[0 1]>>' },
    { number: 11, body: '<</FunctionType 3/Domain[0 1]/Range[0 1 0 1 0 1 0 1]/Functions[12 0 R]/Bounds[]/Encode[0 1]>>' },
    { number: 12, body: '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0.1 0.9 0.4 0]/N 1>>' },
  ]);

// A page that selects a DeviceN space of five colorants and fills at the tints it starts with and at others, and fills in an Indexed space over another DeviceN space naming the same array of colorants.
const deviceNColorantsSource = (): Uint8Array<ArrayBuffer> =>
  onePage(
    '/ColorSpace<</N[/DeviceN 10 0 R/DeviceGray 11 0 R]/I[/Indexed[/DeviceN 10 0 R/DeviceGray 11 0 R]1<00000000004080C0FF20>]>>',
    `/N cs ${FILL} 0.1 0.2 0.3 0.4 0.5 scn ${FILL} /I cs 1 sc ${FILL}`,
    [
      { number: 10, body: '[/A/B/C/D/E]' },
      { number: 11, body: streamBody('/FunctionType 4/Domain[0 1 0 1 0 1 0 1 0 1]/Range[0 1]', '{ pop pop pop pop }') },
    ],
  );

// A page that fills in a Separation space whose stitching function's three subfunctions name one array as C0.
const sharedFunctionArraysSource = (): Uint8Array<ArrayBuffer> =>
  onePage(
    `/ColorSpace<</S[/Separation/Shared/DeviceCMYK<</FunctionType 3/Domain[0 1]/Functions[${'<</FunctionType 2/Domain[0 1]/C0 10 0 R/C1[0 1 0 0]/N 1>>'.repeat(3)}]/Bounds[0.25 0.5]/Encode[0 0.25 0.25 0.5 0.5 1]>>]>>`,
    `/S cs 0.75 scn ${FILL}`,
    [{ number: 10, body: '[0 0 0 0]' }],
  );

// A page that fills twice in a DeviceN space of nine colorants whose tint transform is a sampled function, first at one sample and then between the samples of three axes.
const manyTintsSource = (): Uint8Array<ArrayBuffer> =>
  onePage(
    `/ColorSpace<</N[/DeviceN[${Array.from('ABCDEFGHI', name => `/${name}`).join('')}]/DeviceGray 10 0 R]>>`,
    `/N cs 0 1 0 1 0 0 0 0 1 scn ${FILL} 0 0.5 0 0.25 0 0 0 0 0.75 scn ${FILL}`,
    [
      {
        number: 10,
        body: streamBody(
          `/FunctionType 0/Domain[${'0 1 '.repeat(9)}]/Range[0 1]/Size[${'2 '.repeat(9)}]/BitsPerSample 8`,
          latin1Text(Uint8Array.from({ length: 512 }, (_, index) => index % 251)),
        ),
      },
    ],
  );

// A page that fills in a DeviceN space of two colorants whose tint transform is a sampled function of Order 3, of four samples on one axis and three on the other.
const cubicTintSource = (): Uint8Array<ArrayBuffer> =>
  onePage('/ColorSpace<</N[/DeviceN[/A/B]/DeviceGray 10 0 R]>>', `/N cs 0.5 0.25 scn ${FILL}`, [
    { number: 10, body: streamBody('/FunctionType 0/Domain[0 1 0 1]/Range[0 1]/Size[4 3]/BitsPerSample 8/Order 3', 'abcdefghijkl') },
  ]);

// Drawn at 72 pixels per inch, each point of the 40 by 30 point pages below is one pixel.
const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// A one-page PDF 40 by 30 points: catalog 1, page tree 2, page 3 with content stream 4, then `objects`.
const renderSource = (resources: string, content: string, objects: ReadonlyArray<TestObject> = [], mediaBox = '0 0 40 30'): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[${mediaBox}]/Resources<<${resources}>>/Contents 4 0 R>>` },
        { number: 4, body: streamBody('', content) },
        ...objects,
      ],
    },
  ]).bytes;

// A closed path of four Bézier curves around (20, 15) with radii 14 and 13, which flattening turns into many lines.
const CURVE = '20 2 m 27.7 2 34 7.8 34 15 c 34 22.2 27.7 28 20 28 c 12.3 28 6 22.2 6 15 c 6 7.8 12.3 2 20 2 c h';

// A rectangle 29 by 17: its band of 493 pixels is swept once and composited once, 986 cells; its move and three lines are 4 recorded points, and its three lines and closing line 4 flattened segments.
const rectangleFillSource = (): Uint8Array<ArrayBuffer> => renderSource('', '0 0 1 rg 3 4 29 17 re f');

// The curved path filled: its move and four curves are 13 recorded points, which flattening at a tenth of a pixel turns into 33 segments.
const curveFillSource = (): Uint8Array<ArrayBuffer> => renderSource('', `0 0 1 rg ${CURVE} f`);

// Combs of 20 teeth along a bar, each tooth 23.5 or 33.5 points long and 0.1 thick, 0.2 apart, whose contour does not cross itself, so that the fill is scanned in the accumulate mode: the tall one's 40 long sides lie in 4 pixel columns and cross 24 rows each, and the wide one's lie in 4 rows and, a hundredth of a point out of level, cross 34 columns each.
const TEETH = Array.from({ length: 20 }, (_, tooth) => 10 + tooth / 5);
const fixed = (value: number): string => String(Math.round(value * 1000) / 1000);
const tallCombFillSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '',
    `0 0 1 rg 10 3 m ${TEETH.map(x => `${fixed(x)} 3.5 l ${fixed(x)} 27 l ${fixed(x + 0.1)} 27 l ${fixed(x + 0.1)} 3.5 l`).join(' ')} 15 3.5 l 15 3 l h f`,
  );
const wideCombFillSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '',
    `0 0 1 rg 3 10 m ${TEETH.map(y => `3.5 ${fixed(y)} l 37 ${fixed(y + 0.01)} l 37 ${fixed(y + 0.1)} l 3.5 ${fixed(y + 0.11)} l`).join(' ')} 3.5 15 l 3 15 l h f`,
  );

// Two rectangles wound the same way that cross, where the winding number reaches 2, so the fill is scanned in the overlapping mode.
// Its vertical edges, two 10 rows high and two 24 rows high, take 64 samples a row: (2 × 10 + 2 × 24) × 64 = 4,352 sample-edge visits.
const overlappingFillSource = (): Uint8Array<ArrayBuffer> => renderSource('', '0 0 1 rg 3 4 20 10 re 10 2 8 24 re f');

// Two nested rectangular clips, which narrow the clip's rectangle without a mask: 2 clip nodes and 8 recorded points, then a fill of the page within them, whose band is the inner clip's 300 pixels.
const rectangleClipsSource = (): Uint8Array<ArrayBuffer> => renderSource('', 'q 2 2 36 26 re W n q 5 4 20 15 re W n 0 0 1 rg 0 0 40 30 re f Q Q');

// The curved clip and inside it a triangle clip, each a mask: 33 and 3 flattened segments, and the triangle's mask of 672 pixels intersected with the curve's; then a fill of the page within them.
const maskClipsSource = (): Uint8Array<ArrayBuffer> => renderSource('', `q ${CURVE} W n 4 3 m 37 9 l 12 27 l h W n 0 0 1 rg 0 0 40 30 re f Q`);

// A TrueType font, object 10, whose descriptor 11 embeds `program` as FontFile2 in object 12, or embeds none when `program` is undefined; Flags 32 makes it nonsymbolic, so codes select glyphs by name through the (3, 1) cmap subtable.
const trueTypeFontObjects = (program: Uint8Array | undefined): ReadonlyArray<TestObject> => [
  {
    number: 10,
    body: '<</Type/Font/Subtype/TrueType/BaseFont/Boxes/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 67/Widths[500 500 600]/FontDescriptor 11 0 R>>',
  },
  { number: 11, body: `<</Type/FontDescriptor/FontName/Boxes/Flags 32/Ascent 800/Descent -200${program === undefined ? '' : '/FontFile2 12 0 R'}>>` },
  ...(program === undefined ? [] : [{ number: 12, body: streamBody('', latin1Text(program)) }]),
];

// Glyph A is a rectangle of 4 points, B a contour of 3 points with an off-curve one, and C a composite of two component records placing A and B.
const trueTypeProgram = (): Uint8Array =>
  syntheticTrueType({
    name: 'Boxes',
    glyphs: [
      { advance: 500 },
      { advance: 500, box: [40, 0, 460, 700] },
      {
        advance: 500,
        box: [0, 0, 500, 700],
        contours: [
          [
            [0, 0, true],
            [500, 0, true],
            [250, 700, false],
          ],
        ],
      },
      {
        advance: 600,
        box: [0, 0, 600, 700],
        components: [
          { glyph: 1, offset: [0, 0] },
          { glyph: 2, offset: [100, 0] },
        ],
      },
    ],
    characters: [
      [0x41, 1],
      [0x42, 2],
      [0x43, 3],
    ],
  });

// The font of trueTypeTextSource, its program behind an array of three filters, the Identity crypt filter, ASCIIHexDecode and FlateDecode.
const arrayFilterFontSource = (program: Uint8Array): Uint8Array<ArrayBuffer> =>
  renderSource('/Font<</F1 10 0 R>>', FILL, [
    ...trueTypeFontObjects(program).filter(({ number }) => number !== 12),
    { number: 12, body: streamBody('/Filter[/Crypt/ASCIIHexDecode/FlateDecode]', `${deflateZlib(program).toHex()}>`) },
  ]);

// A, B and A again at 20 points: A's 4 points are read and held in its outline and B's 3 likewise, 14 points, and the second A is taken from the outline cache; each of the three draws charges its outline's points.
const trueTypeTextSource = (program: Uint8Array): Uint8Array<ArrayBuffer> =>
  renderSource('/Font<</F1 10 0 R>>', '0 0 1 rg BT /F1 20 Tf 2 6 Td (ABA) Tj ET', trueTypeFontObjects(program));

// C alone at 20 points: its 2 component records, and the 4 + 3 points of the glyphs they place read, copied into C and held in its outline, 21 points; where A and B overlap the winding reaches 2, so the glyph is scanned in the overlapping mode.
const compositeGlyphSource = (program: Uint8Array): Uint8Array<ArrayBuffer> =>
  renderSource('/Font<</F1 10 0 R>>', '0 0 1 rg BT /F1 20 Tf 8 6 Td (C) Tj ET', trueTypeFontObjects(program));

// A, whose glyf entry declares 600 points by repeated flags and holds no coordinates, and B, a composite that reads and copies the 4 points of glyph 3 and then names a component the program lacks: each is drawn as a box, and each is charged the points it declares, reads and copies and the records it walks.
const damagedGlyphsSource = (): Uint8Array<ArrayBuffer> => {
  const box = [0, 0, 0, 0, 0, 0, 0, 0];
  const program = syntheticTrueType({
    name: 'Damaged',
    glyphs: [
      { advance: 500 },
      { advance: 500, data: [0, 1, ...box, 0x02, 0x57, 0, 0, 0x3b, 255, 0x3b, 255, 0x3b, 87] },
      { advance: 500, data: [0xff, 0xff, ...box, 0, 0x22, 0, 3, 0, 0, 0, 0x02, 0, 9, 0, 0] },
      { advance: 500, box: [40, 0, 460, 700] },
    ],
    characters: [
      [0x41, 1],
      [0x42, 2],
    ],
  });
  return renderSource('/Font<</F1 10 0 R>>', '0 0 1 rg BT /F1 20 Tf 2 6 Td (AB) Tj ET', trueTypeFontObjects(program));
};

// A and B in render mode 7, which adds them to the clip: 2 clip glyphs in 1 clip node, each outline's points charged as the union of their boxes is measured and again as it is flattened, the two outlines scanned into the mask together as one nonzero path, the mask's pixels charged as cells, then a fill of the page within them.
const textClipSource = (program: Uint8Array): Uint8Array<ArrayBuffer> =>
  renderSource('/Font<</F1 10 0 R>>', 'BT /F1 24 Tf 7 Tr 3 5 Td (AB) Tj ET 0 0 1 rg 0 0 40 30 re f', trueTypeFontObjects(program));

// A shown eight times at 20 points: its outline is read once and taken from the cache seven times, and each of the eight draws charges its 4 points.
const repeatedGlyphSource = (program: Uint8Array): Uint8Array<ArrayBuffer> =>
  renderSource('/Font<</F1 10 0 R>>', '0 0 1 rg BT /F1 20 Tf -10 Tc 2 6 Td (AAAAAAAA) Tj ET', trueTypeFontObjects(program));

// An image drawn twice in DeviceCMYK under an indirect ColorSpace dictionary whose DefaultCMYK is an indirect ICCBased space.
const imageDefaultsSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/ColorSpace 11 0 R/XObject<</Im 10 0 R>>', '/Im Do /Im Do', [
    { number: 10, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceCMYK', '\u0001\u0002\u0003\u0004') },
    { number: 11, body: '<</DefaultCMYK 12 0 R>>' },
    { number: 12, body: '[/ICCBased 13 0 R]' },
    { number: 13, body: streamBody('/N 4', '') },
  ]);

// A rectangular clip, a string in render mode 7 with no font set, whose glyphs are not known, and an A under both.
const lostTextClipSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>', '0 0 30 20 re W n BT 7 Tr (A) Tj ET BT /F1 10 Tf 0 Tr 3 5 Td (A) Tj ET');

// C, the composite of 7 points, shown six times on itself in render mode 7: each copy's points are charged as the union of the boxes is measured and again as it is flattened, and the copies are scanned together as one nonzero path into the mask, which is small; then a fill of a corner within the clip.
const textClipGlyphsSource = (program: Uint8Array): Uint8Array<ArrayBuffer> =>
  renderSource('/Font<</F1 10 0 R>>', 'BT /F1 8 Tf 7 Tr -4.8 Tc 3 5 Td (CCCCCC) Tj ET 0 0 1 rg 0 0 5 5 re f', trueTypeFontObjects(program));

// 100 triangle glyphs, GIDs 1 to 100, of a TrueType program under Identity-H, each shown twice in one text object as a clip, then a fill within it; the Type 0 font is object 10, named F1, or with `longName` written directly in the page's resources under a name of 60,000 bytes, whose key holds it in hexadecimal.
const textClipReadAgainSource = (longName = false): Uint8Array<ArrayBuffer> => {
  const triangles = 100;
  const program = syntheticTrueType({
    name: 'Tri',
    glyphs: [
      { advance: 500 },
      ...Array.from({ length: triangles }, () => ({
        advance: 500,
        box: [0, 0, 500, 700] as const,
        contours: [
          [
            [0, 0, true],
            [500, 0, true],
            [250, 700, true],
          ] as const,
        ],
      })),
    ],
    characters: [[0x41, 1]],
  });
  const codes = `<${Array.from({ length: triangles }, (_, index) => (index + 1).toString(16).padStart(4, '0')).join('')}>`;
  const font = '<</Type/Font/Subtype/Type0/BaseFont/Tri/Encoding/Identity-H/DescendantFonts[13 0 R]>>';
  const name = longName ? 'A'.repeat(60_000) : 'F1';
  return renderSource(
    longName ? `/Font<</${name} ${font}>>` : '/Font<</F1 10 0 R>>',
    `BT 7 Tr /${name} 1 Tf ${codes} Tj 0 0 Td ${codes} Tj ET 0 0 1 rg 0 0 40 30 re f`,
    [
      ...(longName ? [] : [{ number: 10, body: font }]),
      { number: 11, body: '<</Type/FontDescriptor/FontName/Tri/Flags 4/Ascent 800/Descent -200/FontFile2 12 0 R>>' },
      { number: 12, body: streamBody('', latin1Text(program)) },
      {
        number: 13,
        body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Tri/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor 11 0 R/CIDToGIDMap/Identity/DW 500>>',
      },
    ],
  );
};

// A fill in an ICCBased space whose profile has a malformed copyright tag: the profile is used, so the indirect Alternate, object 6, stays unread.
const malformedCopyrightSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/ColorSpace<</T[/ICCBased 5 0 R]>>', '/T cs 0.2 0.4 0.6 sc 0 0 20 30 re f', [
    { number: 5, body: streamBody('/N 3/Alternate 6 0 R', latin1Text(withMalformedCopyright(rgbProfileWithCurve(gammaCurveTag(1.5))))) },
    { number: 6, body: '[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]' },
  ]);

// A fill in T, an ICCBased space over the Display P3 profile, then one in S, a Separation space over the same profile with a direct type 2 tint transform: at a keptStateScaleBytes of 16,000, S, which counts within the profile's length of the bound, is drawn after T as it is drawn alone, counting and checking the profile T kept as decoding it would.
const sharedProfileSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/ColorSpace<</S 5 0 R/T 7 0 R>>', '/T cs 0.2 0.4 0.6 sc 0 0 20 30 re f /S cs 1 sc 20 0 20 30 re f', [
    { number: 5, body: '[/Separation/Spot[/ICCBased 102 0 R]<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 0.5 0]/N 1>>]' },
    { number: 7, body: '[/ICCBased 102 0 R]' },
    { number: 102, body: streamBody('/N 3/Filter/ASCIIHexDecode', `${Array.from(displayP3Bytes, byte => byte.toString(16).padStart(2, '0')).join('')}>`) },
  ]);

// Empty forms /A and /B drawn once and /C three times, each naming its filter through an object of its own.
const untrackedFormsSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '/XObject<</A 10 0 R/B 12 0 R/C 14 0 R>>',
    '/A Do /B Do /C Do /C Do /C Do',
    [10, 12, 14].flatMap(number => [
      { number, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Filter ${String(number + 1)} 0 R`, '>') },
      { number: number + 1, body: '/ASCIIHexDecode' },
    ]),
  );

// 36 unfiltered copies of the FOGRA28L CMYK profile, objects 200 to 235, each named by three ICCBased spaces of their own objects, 10 to 117; each of the 108 spaces is painted once and then all are painted again in the same order.
const profileGroupsSource = (): Uint8Array<ArrayBuffer> => {
  const spaces = Array.from({ length: 108 }, (_, index) => index);
  const profile = latin1Text(fograBytes);
  const paints = spaces.map(index => `/C${String(index)} cs 0 0 0 0.5 sc 0 0 1 1 re f`).join(' ');
  return renderSource(`/ColorSpace<<${spaces.map(index => `/C${String(index)} ${String(10 + index)} 0 R`).join('')}>>`, `${paints} ${paints}`, [
    ...spaces.map(index => ({ number: 10 + index, body: `[/ICCBased ${String(200 + Math.floor(index / 3))} 0 R]` })),
    ...Array.from({ length: 36 }, (_, index) => ({ number: 200 + index, body: streamBody('/N 4', profile) })),
  ]);
};

// X, a Separation space over DeviceRGB whose colorant is object 9, the name ASCIIHexDecode, which the Filter of its calculator tint transform names too, and whose array holds 23 zeros and a string of 104 bytes, so that it counts close to the 8,000 bytes one space may count at a keptStateScaleBytes of 16,000; the DefaultRGB space's array holds 200,000 spaces, and building it while X is built pushes object 9 out of the document's 65,536 bytes of parsed objects before the transform reads it again. X counts object 9 once, and is drawn.
const reparsedColorantSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/ColorSpace<</DefaultRGB 20 0 R/X 5 0 R>>', '/X cs 1 sc 0 0 1 1 re f', [
    { number: 5, body: `[/Separation 9 0 R/DeviceRGB 10 0 R ${Array.from({ length: 23 }, () => '0').join(' ')} (${'x'.repeat(104)})]` },
    { number: 9, body: '/ASCIIHexDecode' },
    // The calculator program {dup dup}.
    { number: 10, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1 0 1 0 1]/Filter 9 0 R', `${latin1Bytes('{dup dup}').toHex()}>`) },
    // Object 20's 1,635 bytes of syntax cost 65,528 of the cache's 65,536 bytes, so reading it pushes every other object out.
    { number: 20, body: `[/CalRGB 21 0 R${' '.repeat(1619)}]` },
    { number: 21, body: '<</WhitePoint[0.9505 1 1.089]>>' },
  ]);

// Widgets 100 and 102, printing NoView widgets with no appearance, share parent field 50 of FT /Tx; a Square, 101, drawn between them, shows text in a font with no program, so that fontProvider is asked for one, and the provider sets object 50 to a field of FT /Sig, so that the field type of 102 is read again after the edit.
const parentFieldEditSource = (): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(
    textPdfBytes({
      pages: [{ content: '', resources: '', entries: '/CropBox[0 0 20 20]/Annots[100 0 R 101 0 R 102 0 R]' }],
      objects: [
        { number: 50, body: '<</FT/Tx/T(p)/Kids[100 0 R 102 0 R]>>' },
        { number: 100, body: '<</Type/Annot/Subtype/Widget/Rect[0 0 10 10]/F 36/Parent 50 0 R>>' },
        { number: 101, body: '<</Type/Annot/Subtype/Square/F 4/Rect[0 0 10 10]/AP<</N 103 0 R>>>>' },
        { number: 102, body: '<</Type/Annot/Subtype/Widget/Rect[0 0 10 10]/F 36/Parent 50 0 R>>' },
        { number: 103, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</Font<</F2 20 0 R>>>>', 'BT /F2 10 Tf 1 1 Td (A) Tj ET') },
        { number: 20, body: '<</Type/Font/Subtype/TrueType/BaseFont/Missing/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]>>' },
      ],
    }),
  );

// A in font 10, Foo, a TrueType font with no program, then font 10 selected again and A shown again; object 12 is the same font with BaseFont Baz, which a provider that sets font 10 to it changes the request of.
const providerAskedAgainSource = (): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(
    textPdfBytes({
      pages: [{ content: 'BT /F 10 Tf 1 1 Td (A) Tj /F 10 Tf (A) Tj ET', resources: '/Font<</F 10 0 R>>', entries: '/CropBox[0 0 20 12]' }],
      objects: [
        { number: 10, body: '<</Type/Font/Subtype/TrueType/BaseFont/Foo/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]>>' },
        { number: 12, body: '<</Type/Font/Subtype/TrueType/BaseFont/Baz/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]>>' },
      ],
    }),
  );

// A twice in one selection of font 10, Foo, a TrueType font whose descriptor 11 embeds no program; object 12 is a descriptor that embeds the program as FontFile2 stream 13, which a provider that sets descriptor 11 to it gives the font after the first glyph.
const providerEmbedsProgramSource = (program: Uint8Array): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(
    textPdfBytes({
      pages: [{ content: 'BT /F 10 Tf 1 1 Td (A) Tj (A) Tj ET', resources: '/Font<</F 10 0 R>>', entries: '/CropBox[0 0 20 12]' }],
      objects: [
        {
          number: 10,
          body: '<</Type/Font/Subtype/TrueType/BaseFont/Foo/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 11 0 R>>',
        },
        { number: 11, body: '<</Type/FontDescriptor/FontName/Foo/Flags 32/Ascent 800/Descent -200>>' },
        { number: 12, body: '<</Type/FontDescriptor/FontName/Foo/Flags 32/Ascent 800/Descent -200/FontFile2 13 0 R>>' },
        { number: 13, body: streamBody('', latin1Text(program)) },
      ],
    }),
  );

// A fill in CS0, an Indexed space over the name DeviceGray given through a reference, 5 0 R, then a fill in DeviceGray given by name, under a CalGray DefaultGray: a device name given through a reference is kept apart from the name given directly, so the Default space is resolved once for each form, on a document that keeps no parsed object parsing its object again.
const defaultSpaceNameFormsSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/ColorSpace<</DefaultGray 6 0 R/CS0[/Indexed 5 0 R 1<0080>]>>', '/CS0 cs 1 sc 0 0 1 1 re f 0.5 g 1 0 1 1 re f', [
    { number: 5, body: '/DeviceGray' },
    { number: 6, body: '[/CalGray<</WhitePoint[0.9505 1 1.089]>>]' },
  ]);

// A fill in K, an ICCBased space over profile 200, and then one in P, an Indexed space over an Indexed space over K, which finds K kept; profiles 200 to 230 hold no data, each naming the next in an ICCBased Alternate and the last DeviceRGB, which lies 31 levels below K and so 33 below P, past the 32 levels colour spaces may nest: ResourceLimitError `color-space-depth` ends the page at P.
const cachedSpaceDepthSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/ColorSpace<</K 10 0 R/P 12 0 R>>', '/K cs 1 0 0 sc 0 0 1 1 re f /P cs 1 sc 1 0 1 1 re f', [
    { number: 10, body: '[/ICCBased 200 0 R]' },
    { number: 11, body: '[/Indexed 10 0 R 1<00ff0033ff33>]' },
    { number: 12, body: '[/Indexed 11 0 R 1<00ff>]' },
    ...Array.from({ length: 31 }, (_, index) => ({
      number: 200 + index,
      body: streamBody(`/N 3/Alternate${index === 30 ? '/DeviceRGB' : `[/ICCBased ${String(201 + index)} 0 R]`}`, ''),
    })),
  ]);

// A fill in A, an ICCBased space over the Display P3 profile, then one in X, an Indexed space given in the page's resources over an ICCBased base on the same profile whose array also holds a string of 323,613 bytes, then one in S, a space that names DeviceRGB through a reference, and then X again: at a keptStateScaleBytes of 655,360 the profile and X count just under the bound together, X finds the profile kept and its own check drops the kept colour spaces, and S is then kept, so the second X is built again unless a space kept after the drop counts what it counts alone.
const keptProfileIndexedSource = (): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(
    textPdfBytes({
      pages: [
        {
          content: '/A cs 0.2 0.4 0.6 sc 0 0 1 1 re f /X cs 0 sc 0 0 1 1 re f /S cs 0.2 0.4 0.6 sc 0 0 1 1 re f /X cs 0 sc 0 0 1 1 re f',
          resources: `/ColorSpace<</A 7 0 R/X[/Indexed[/ICCBased 103 0 R(${'A'.repeat(323_613)})]255 10 0 R]/S 11 0 R>>`,
        },
      ],
      objects: [
        { number: 7, body: '[/ICCBased 103 0 R]' },
        { number: 10, body: streamBody('', 'A'.repeat(768)) },
        { number: 11, body: '/DeviceRGB' },
        { number: 103, body: streamBody('/N 3/Filter/ASCIIHexDecode', `${Array.from(displayP3Bytes, byte => byte.toString(16).padStart(2, '0')).join('')}>`) },
      ],
    }),
  );

// A fill in T, an ICCBased space over the sRGB profile, then one in X, an Indexed space over a base on the same profile whose array holds 380 zeros, then one in Z, a CalRGB space whose array holds 380 zeros, and then X again: at a keptStateScaleBytes of 262,144, where two colour spaces are kept, X finds the profile kept, its lookup and palette drop the kept spaces as they are counted, and Z is kept beside X, so the second X finds X kept unless X counts more than it counts alone.
const keptAfterBuildDropSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '/ColorSpace<</T 7 0 R/X 9 0 R/Z 12 0 R>>',
    '/T cs 0.2 0.4 0.6 sc 0 0 1 1 re f /X cs 0 sc 0 0 1 1 re f /Z cs 0.2 0.4 0.6 sc 0 0 1 1 re f /X cs 0 sc 0 0 1 1 re f',
    [
      { number: 7, body: '[/ICCBased 103 0 R]' },
      { number: 8, body: `[/ICCBased 103 0 R ${Array.from({ length: 380 }, () => '0').join(' ')}]` },
      { number: 9, body: `[/Indexed 8 0 R 255<${'00'.repeat(768)}>]` },
      { number: 12, body: `[/CalRGB<</WhitePoint[0.9505 1 1.089]>> ${Array.from({ length: 380 }, () => '0').join(' ')}]` },
      { number: 103, body: streamBody('/N 3/Filter/ASCIIHexDecode', `${srgbProfileBytes().toHex()}>`) },
    ],
  );

// Three Separation spaces whose tint transforms are distinct Type 2 functions: a fill through an uncoloured tiling pattern over the first, a stroke in the second and an axial shading in the third painted with sh, each transform charged for its build, one byte for each value of its object, 14 for each, beside its evaluations.
const tintBuildRoutesSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '/ColorSpace<</P[/Pattern 10 0 R]/S 11 0 R>>/Pattern<</T 15 0 R>>/Shading<</Sh 16 0 R>>',
    '/P cs 0.5 /T scn 2 2 10 10 re f /S CS 0.5 SCN 2 20 m 30 20 l S 20 2 10 10 re W n /Sh sh',
    [
      { number: 10, body: '[/Separation/SpotA/DeviceRGB 12 0 R]' },
      { number: 11, body: '[/Separation/SpotB/DeviceRGB 13 0 R]' },
      { number: 12, body: '<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[0.2 0.4 0.6]/N 1>>' },
      { number: 13, body: '<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[0.6 0.2 0.4]/N 1>>' },
      { number: 14, body: '<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[0.4 0.6 0.2]/N 1>>' },
      { number: 15, body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1/Resources<<>>', '0 0 1 1 re f') },
      {
        number: 16,
        body: '<</ShadingType 2/ColorSpace[/Separation/SpotC/DeviceRGB 14 0 R]/Coords[20 0 30 0]/Function<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>>>',
      },
    ],
  );

// R is a Separation space whose tint transform stitches 85 Type 2 functions, whose 86 function objects count more than the 262,144 bytes one space may count at a keptStateScaleBytes of 524,288.
const REFUSED_SPACE: ReadonlyArray<TestObject> = [
  { number: 10, body: '[/Separation/Spot/DeviceGray 11 0 R]' },
  {
    number: 11,
    body: `<</FunctionType 3/Domain[0 1]/Functions[${'<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>'.repeat(85)}]/Bounds[${Array.from({ length: 84 }, (_, bound) => String((bound + 1) / 85)).join(' ')}]/Encode[${'0 1 '.repeat(85)}]>>`,
  },
];
const REFUSED_FILLS = '/R cs 0.5 scn 2 2 10 10 re f /R cs 0.5 scn 20 2 10 10 re f';

// The second fill finds the refusal by reference after parsing the space again.
const refusedReparsedSource = (): Uint8Array<ArrayBuffer> => renderSource('/ColorSpace<</R 10 0 R>>', REFUSED_FILLS, REFUSED_SPACE);

// The shading uses the same parsed object as the second fill and finds the refusal by object.
const refusedReparsedShadingSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '/ColorSpace<</R 10 0 R>>/Shading<</Sh<</ShadingType 2/ColorSpace 10 0 R/Coords[0 0 40 0]/Function<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>>>>>',
    `${REFUSED_FILLS} /Sh sh`,
    REFUSED_SPACE,
  );

// 64 indirect ExtGStates, each setting its own line width and stroke alpha, selected in turn four times with a stroke after each, which a document that keeps no parsed object parses again at each gs unless the page keeps what gs read of them.
const keptGraphicsStatesSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    `/ExtGState<<${Array.from({ length: 64 }, (_, index) => `/G${String(index)} ${String(10 + index)} 0 R`).join('')}>>`,
    Array.from({ length: 64 }, (_, index) => `/G${String(index)} gs 0 ${String(index % 30)} m 40 ${String(index % 30)} l S `)
      .join('')
      .repeat(4),
    Array.from({ length: 64 }, (_, index) => ({ number: 10 + index, body: `<</LW ${String(1 + (index % 5))}/CA ${String((index % 4) / 4 + 0.25)}>>` })),
  );

// Fills in T, an ICCBased space over the sRGB profile, F and G, a CalRGB and a CalGray space, B, an ICCBased space on the same profile whose array holds 300 zeros, I, an Indexed space over B, Z, a CalRGB space whose array holds 580 zeros, and I again: at a keptStateScaleBytes of 393,216, where three colour spaces are kept, B finds the profile kept and keeping it drops the kept spaces, I finds B kept and Z is kept beside B and I, so the second I finds I kept unless I counts from B more than B counts alone.
const keptOverDroppedBaseSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '/ColorSpace<</T 7 0 R/F 13 0 R/G 14 0 R/B 8 0 R/I 9 0 R/Z 12 0 R>>',
    '/T cs 0.2 0.4 0.6 sc 0 0 1 1 re f /F cs 0.2 0.4 0.6 sc 0 0 1 1 re f /G cs 0.5 sc 0 0 1 1 re f /B cs 0.2 0.4 0.6 sc 0 0 1 1 re f /I cs 0 sc 0 0 1 1 re f /Z cs 0.2 0.4 0.6 sc 0 0 1 1 re f /I cs 0 sc 0 0 1 1 re f',
    [
      { number: 7, body: '[/ICCBased 103 0 R]' },
      { number: 8, body: `[/ICCBased 103 0 R ${Array.from({ length: 300 }, () => '0').join(' ')}]` },
      { number: 9, body: `[/Indexed 8 0 R 255<${'00'.repeat(768)}>]` },
      { number: 12, body: `[/CalRGB<</WhitePoint[0.9505 1 1.089]>> ${Array.from({ length: 580 }, () => '0').join(' ')}]` },
      { number: 13, body: '[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]' },
      { number: 14, body: '[/CalGray<</WhitePoint[0.9505 1 1.089]>>]' },
      { number: 103, body: streamBody('/N 3/Filter/ASCIIHexDecode', `${srgbProfileBytes().toHex()}>`) },
    ],
  );

// Two As 30 points apart in render mode 7: the mask over the union of their boxes spans the page between them, its pixels charged as cells, while the glyphs cover little of it; then a fill of a corner within the clip.
const textClipMaskSource = (program: Uint8Array): Uint8Array<ArrayBuffer> =>
  renderSource('/Font<</F1 10 0 R>>', 'BT /F1 10 Tf 7 Tr 25 Tc 3 2 Td (AA) Tj ET 0 0 1 rg 0 0 5 5 re f', trueTypeFontObjects(program));

// 16,385 copies of A stacked in render mode 7, 65,540 flattened segments together, past the 65,536 one path holds: the clip is built glyph by glyph, each copy scanned on its own and the pixels of its box charged as cells as it is united into the mask; then a fill within the clip.
const textClipApproximatedSource = (program: Uint8Array): Uint8Array<ArrayBuffer> =>
  renderSource('/Font<</F1 10 0 R>>', `BT /F1 10 Tf 7 Tr -5 Tc 3 5 Td (${'A'.repeat(16_385)}) Tj ET 0 0 1 rg 0 0 40 30 re f`, trueTypeFontObjects(program));

// A and B in font 10 and A in font 20, whose descriptor 21 names the same FontFile2 stream 12 as font 10's: the stream is decoded and its program read once for both fonts, while each font reads its glyphs' outlines.
const sharedFontProgramSource = (program: Uint8Array): Uint8Array<ArrayBuffer> =>
  renderSource('/Font<</F1 10 0 R/F2 20 0 R>>', '0 0 1 rg BT /F1 20 Tf 2 6 Td (AB) Tj /F2 20 Tf (A) Tj ET', [
    ...trueTypeFontObjects(program),
    {
      number: 20,
      body: '<</Type/Font/Subtype/TrueType/BaseFont/Boxes/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 67/Widths[500 500 600]/FontDescriptor 21 0 R>>',
    },
    { number: 21, body: '<</Type/FontDescriptor/FontName/Boxes/Flags 32/Ascent 800/Descent -200/FontFile2 12 0 R>>' },
  ]);

// The padding in zeros of the three TrueType programs of the evicted-program page, in the order of their fonts, so that their lengths differ.
const EVICTED_PADDING = [500, 0, 250] as const;

// A TrueType program whose glyph for A is a rectangle, with a table of `padding` zeros no reader looks at.
const paddedTrueTypeProgram = (padding: number): Uint8Array =>
  syntheticTrueType({
    name: 'Boxes',
    glyphs: [{ advance: 500 }, { advance: 500, box: [40, 0, 460, 700] }],
    characters: [[0x41, 1]],
    extraTables: padding === 0 ? [] : [['zzzz', Array.from({ length: padding }, () => 0)]],
  });

// What one of those programs counts once its glyph for A is selected: 1,024 bytes beside its data, and 72 bytes for each of the 2 segments of its (3, 1) cmap subtable.
const countedEvictedProgram = (padding: number): number => 1024 + paddedTrueTypeProgram(padding).length + 2 * 72;

// The bytes held for font programs that leave room for two of the three, the largest pair: the programs of the first and third fonts.
const EVICTED_ROOM = countedEvictedProgram(EVICTED_PADDING[0]) + countedEvictedProgram(EVICTED_PADDING[2]);

// A shown in fonts 10, 20, 10, 30 and 20, each its own TrueType font naming its own FontFile2 stream (12, 22, 32), the three programs of different lengths: with room for two, the third font's read drops the second's, the least recently used, which is read again, charged again, when its A is shown last, and the glyph comes from the outline cache.
const evictedFontProgramSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '/Font<</F1 10 0 R/F2 20 0 R/F3 30 0 R>>',
    '0 0 1 rg BT /F1 8 Tf 2 6 Td (A) Tj /F2 8 Tf (A) Tj /F1 8 Tf (A) Tj /F3 8 Tf (A) Tj /F2 8 Tf (A) Tj ET',
    EVICTED_PADDING.flatMap((padding, index): ReadonlyArray<TestObject> => {
      const font = 10 + 10 * index;
      return [
        {
          number: font,
          body: `<</Type/Font/Subtype/TrueType/BaseFont/Boxes/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor ${String(font + 1)} 0 R>>`,
        },
        {
          number: font + 1,
          body: `<</Type/FontDescriptor/FontName/Boxes/Flags 32/Ascent 800/Descent -200/FontFile2 ${String(font + 2)} 0 R>>`,
        },
        { number: font + 2, body: streamBody('', latin1Text(paddedTrueTypeProgram(padding))) },
      ];
    }),
  );

// The padding in zeros of the program fontProvider gives on the evicted-clip page, which makes it longer than the embedded program, padded with none.
const EVICTED_CLIP_PADDING = 500;

// The bytes held for font programs on that page: room for the provider's program and 1,024 bytes more, which the embedded program, counted at 1,024 bytes beside its data and its lookups, does not fit in beside it.
const EVICTED_CLIP_ROOM = countedEvictedProgram(EVICTED_CLIP_PADDING) + 1024;

// A in render mode 7 in font 10, which embeds a TrueType program as FontFile2 stream 12, then A in font 20, which embeds none, so that fontProvider gives the longer program: with room for the provider's program alone, it is pinned and drops the embedded one, and each glyph's shape is looked up once, as the union of the glyphs' boxes is measured, so the dropped program is not read again as the glyphs are flattened; then a fill of the page within the clip.
const evictedClipProgramSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/Font<</F1 10 0 R/F2 20 0 R>>', 'BT 7 Tr /F1 8 Tf 2 6 Td (A) Tj /F2 8 Tf (A) Tj ET 0 0 1 rg 0 0 40 30 re f', [
    { number: 10, body: '<</Type/Font/Subtype/TrueType/BaseFont/Boxes/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 11 0 R>>' },
    { number: 11, body: '<</Type/FontDescriptor/FontName/Boxes/Flags 32/Ascent 800/Descent -200/FontFile2 12 0 R>>' },
    { number: 12, body: streamBody('', latin1Text(paddedTrueTypeProgram(0))) },
    {
      number: 20,
      body: '<</Type/Font/Subtype/TrueType/BaseFont/Provided/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 21 0 R>>',
    },
    { number: 21, body: '<</Type/FontDescriptor/FontName/Provided/Flags 32/Ascent 800/Descent -200>>' },
  ]);

// A CFF font whose glyphs A (SID 34) and B (SID 35) are rectangles, embedded as FontFile3 with Subtype Type1C; showing A, B and A again builds two outlines of 5 points each.
const cffProgram = (): Uint8Array =>
  syntheticCffTable({
    name: 'CffBoxes',
    characters: [],
    glyphs: [{ advance: 0 }, { advance: 600, box: [50, 0, 550, 700], sid: 34 }, { advance: 500, box: [0, 100, 450, 600], sid: 35 }],
  }).bytes;

const cffTextSource = (program: Uint8Array): Uint8Array<ArrayBuffer> =>
  renderSource('/Font<</F1 10 0 R>>', '0 0 1 rg BT /F1 20 Tf 2 6 Td (ABA) Tj ET', [
    {
      number: 10,
      body: '<</Type/Font/Subtype/Type1/BaseFont/CffBoxes/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 66/Widths[600 500]/FontDescriptor 11 0 R>>',
    },
    { number: 11, body: '<</Type/FontDescriptor/FontName/CffBoxes/Flags 32/Ascent 800/Descent -200/FontFile3 12 0 R>>' },
    { number: 12, body: streamBody('/Subtype/Type1C', latin1Text(program)) },
  ]);

// The TrueType text with no program embedded, which a fontProvider supplies; the program's length is charged once.
const providedFontSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/Font<</F1 10 0 R>>', '0 0 1 rg BT /F1 20 Tf 2 6 Td (ABA) Tj ET', trueTypeFontObjects(undefined));

// A CFF program for Symbol whose glyphs alpha and beta its own built-in encoding gives codes 0x70 and 0x71, so that through that encoding codes 0x61 and 0x62 select .notdef, which draws nothing.
const providedSymbolProgram = (): Uint8Array =>
  syntheticCffTable({
    name: 'ProvidedSymbol',
    characters: [],
    glyphs: [{ advance: 0 }, { advance: 600, box: [50, 0, 550, 450], name: 'alpha' }, { advance: 600, box: [100, -200, 450, 700], name: 'beta' }],
    keying: { kind: 'name', encoding: [0x70, 0x71] },
  }).bytes;

// Symbol with no program and no Encoding, whose a and b a fontProvider program draws as alpha and beta, the names the Symbol encoding gives codes 0x61 and 0x62 (ISO 32000-1:2008, Annex D.5).
const providedSymbolSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/Font<</F1 10 0 R>>', '0 0 1 rg BT /F1 20 Tf 2 6 Td (ab) Tj ET', [{ number: 10, body: '<</Type/Font/Subtype/Type1/BaseFont/Symbol>>' }]);

// Two tints of a Separation space whose tint transform is a Type 2 function, and one of a space whose Type 4 transform pops more values than it is given: 3 evaluations, 1 of which fails.
const tintSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '/ColorSpace<</Gold[/Separation/Gold/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.2 0.8 0.1]/N 1>>]/Broken[/Separation/Broken/DeviceCMYK 10 0 R]>>',
    '/Gold cs 0.3 scn 3 4 10 10 re f 0.7 scn 15 4 10 10 re f /Broken cs 0.5 scn 27 4 10 10 re f',
    [{ number: 10, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1 0 1 0 1 0 1]', '{ pop pop pop }') }],
  );

// A rectangle filled and stroked with B under a clip whose right side cuts pixels in half: both parts are scanned within the clip's pixels, and the clip's coverage over the union of their bands is charged as cells.
const clippedKnockoutSource = (): Uint8Array<ArrayBuffer> => renderSource('', '0 0 14.5 30 re W n 1 0 0 rg 0 0 1 RG 2 w 4 4 32 22 re B');

// Two axial shadings in DeviceRGB painted with sh inside a rectangular clip: the first's Function is an array naming one indirect function twice and another once, which one reader builds, and whose three functions the paint evaluates; the second's names four functions for three components and is skipped before any is built, charging nothing for them.
const shadingFunctionArraySource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/Shading<</Sh 10 0 R/Wrong 13 0 R>>', '4 4 20 10 re W n /Sh sh /Wrong sh', [
    { number: 10, body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 40 0]/Function[11 0 R 11 0 R 12 0 R]>>' },
    { number: 13, body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 40 0]/Function[11 0 R 11 0 R 12 0 R 12 0 R]>>' },
    { number: 11, body: '<</FunctionType 2/Domain[0 1]/C0[0.2]/C1[0.6]/N 1>>' },
    { number: 12, body: '<</FunctionType 2/Domain[0 1]/C0[0.1]/C1[0.9]/N 1>>' },
  ]);

// A right angle 2 wide, stroked: the stroker emits the outline's points, and filling the outline flattens and scans it.
const strokeSource = (): Uint8Array<ArrayBuffer> => renderSource('', '0 0 1 RG 2 w 4 4 m 36 4 l 36 26 l S');

// The same right angle with a round join, whose arc on the outside of the turn adds eight points to the outline, which charges them as segments and nothing more.
const roundJoinedStrokeSource = (): Uint8Array<ArrayBuffer> => renderSource('', '0 0 1 RG 2 w 1 j 4 4 m 36 4 l 36 26 l S');

// A round join of a line 1 wide that turns by 2^-11 in 6 near 3e12 under a scale of 1e15, stroked where its arc's 16,384 points each round to the point before them, so that the outline drops each one and the arc charges it.
const farRoundJoinSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '',
    '0 0 1 RG 1000000000000000 0 0 1000000000000000 -3000000000000000000000000000.0 -3000000000000000000000000000.0 cm 1 w 1 j 3000000000000 3000000000000 m 3000000000006 3000000000000.0005 l 3000000000012 3000000000000 l S',
  );

// The same right angle with a pen of 0.001 point, which is drawn one pixel wide, and a second right angle of that pen whose centre line lies 2 pixels beyond the page's guard box, a stroke that the reach of its widened pen, 5 pixels with miter joins at the default miter limit, takes in: the stroker emits the outlines' points, and filling them flattens and scans them.
const thinStrokeSource = (): Uint8Array<ArrayBuffer> => renderSource('', '0 0 1 RG 0.001 w 4 4 m 36 4 l 36 26 l S 4 -3 m 36 -3 l 36 -10 l S');

// Three dashed closed curves, each with a pen under a pixel across in one direction and over it in the other, which is widened along the thin one and stroked in the frame of the matrix's singular directions: under [1 0 0.6 0.8] with square caps and bevel joins, under the rotation [0.28 0.96 −0.96 0.28], whose singular values differ in their last digits, with round joins, and under [1.7 0.9 −0.2 0.4] with round joins. The dash pattern takes its steps along each flattened curve, the stroker emits the runs' outlines, and filling them flattens and scans them.
const unevenThinStrokeSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '',
    '0 0 1 RG q 1 0 0.6 0.8 10 15 cm 0.9 w 2 J 2 j [1.3 0.7] 0.4 d -6 2 m -2 -7 3 8 7 -1 c h S Q q 0.28 0.96 -0.96 0.28 20 15 cm 1 w 0 J 1 j [2.5 1.5] 1 d -6 2 m -2 -7 3 8 7 -1 c h S Q q 1.7 0.9 -0.2 0.4 30 15 cm 0.9 w 0 J 1 j [2.5 1.5] 1 d -6 2 m -2 -7 3 8 7 -1 c h S Q',
  );

// A curve 9 points wide with miter joins that turns almost on the spot: each vertex the flattening puts inside it connects as a round join connects, whose arc adds its points to the outline.
const tightCurveStrokeSource = (): Uint8Array<ArrayBuffer> => renderSource('', '0 0 1 RG 9 w 0 j 80 80 m 70 30 80 30 70 60 c S', [], '0 0 100 100');

// A curve 9 points wide with miter joins that turns gently, so that its outline is offset along each side rather than built piece by piece, and the vertices inside it connect as a round join connects them, adding the points of their arcs.
const curveStrokeSource = (): Uint8Array<ArrayBuffer> => renderSource('', '0 0 1 RG 9 w 0 j 10 10 m 30 90 70 90 90 10 c S', [], '0 0 100 100');

// The same right angle dashed [3 2] from a phase of 1: the dash pattern reads its two entries and takes a step for each dash and gap along the two sides.
const dashedStrokeSource = (): Uint8Array<ArrayBuffer> => renderSource('', '0 0 1 RG 2 w [3 2] 1 d 4 4 m 36 4 l 36 26 l S');

// A closed curve 3e8 pixels across, whose flattening emits 65,537 segments, the closure first, before the segment limit skips it.
const segmentLimitSource = (): Uint8Array<ArrayBuffer> => renderSource('', 'q 300000000 0 0 300000000 0 0 cm 0 0 m 0.25 0.5 0.75 0.5 1 0 c h f Q');

// A Flate RGB image of 4 by 4 samples, each a colour of its own, drawn enlarged over 30 by 20 pixels: its inflated bytes, 4 rows, the 12 samples of each row, a miss of its row converter's cache for each of its 16 colours, its cache of 64 slots, and the 600 pixels its coverage and the final pass reach.
const flateRgbImageSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 30 0 0 20 5 5 cm /Im Do Q', [
    {
      number: 10,
      body: flate(
        '/Type/XObject/Subtype/Image/Width 4/Height 4/ColorSpace/DeviceRGB/BitsPerComponent 8',
        Uint8Array.from({ length: 48 }, (_, index) => (index * 37 + 11) % 256),
      ),
    },
  ]);

// An image XObject, object 10, with `dictionary` beside Type and Subtype and the unfiltered `data`.
const imageObject = (dictionary: string, data: Uint8Array, number = 10): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Image${dictionary}`, latin1Text(data)),
});

// An unfiltered DeviceGray image of 256 samples in one row drawn reduced onto 4 by 1 pixels, drawn under the maxRenderBytes of 3,004 that its buffers come to, the two rows of sums of its reducer among them.
const reducedRowImageSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 4 0 0 1 6 9 cm /Im Do Q', [
    imageObject(
      '/Width 256/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8',
      Uint8Array.from({ length: 256 }, (_, index) => (index * 37) % 256),
    ),
  ]);

// An unfiltered DeviceGray image of 12 by 6 samples drawn reduced onto 4 by 3 pixels: it declares and reads its 72 bytes, reads 6 rows of 12 samples each onto 4 by 3 cells, and converts the 256 codes of one component as its converter is built.
const reducedGrayImageSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 4 0 0 3 6 9 cm /Im Do Q', [
    imageObject(
      '/Width 12/Height 6/ColorSpace/DeviceGray/BitsPerComponent 8',
      Uint8Array.from({ length: 72 }, (_, index) => (index * 53 + 19) % 256),
    ),
  ]);

// An unfiltered DeviceGray image of 8 by 3 samples of 1 bit drawn enlarged over 32 by 12 pixels, whose converter is built on its 2 codes rather than 256.
const oneBitImageSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 32 0 0 12 4 9 cm /Im Do Q', [
    imageObject('/Width 8/Height 3/ColorSpace/DeviceGray/BitsPerComponent 1', Uint8Array.of(0b1100_1010, 0b0111_0001, 0b1000_0110)),
  ]);

// A Flate DeviceGray image of 6 by 4 samples whose rows carry the PNG Up predictor (ISO 32000-1:2008, 7.4.4.4), undone as its bytes arrive and charged its output as the predictor yields it.
const predictorImageSource = (): Uint8Array<ArrayBuffer> => {
  const rows = [
    [2, 40, 90, 15, 200, 7, 120],
    [2, 3, 0, 250, 9, 60, 1],
    [2, 0, 17, 5, 0, 33, 2],
    [2, 11, 4, 0, 70, 0, 9],
  ];
  return renderSource('/XObject<</Im 10 0 R>>', 'q 24 0 0 16 8 7 cm /Im Do Q', [
    {
      number: 10,
      body: flate(
        '/Type/XObject/Subtype/Image/Width 6/Height 4/ColorSpace/DeviceGray/BitsPerComponent 8/DecodeParms<</Predictor 12/Columns 6>>',
        Uint8Array.from(rows.flat()),
      ),
    },
  ]);
};

// A Flate DeviceRGB image of 4 by 3 samples whose rows carry the TIFF predictor, each component a difference from the one to its left (ISO 32000-1:2008, 7.4.4.4), undone as its bytes arrive and charged its output as the predictor yields it.
const tiffPredictorImageSource = (): Uint8Array<ArrayBuffer> => {
  const samples = Array.from({ length: 36 }, (_, index) => (index * 41 + 17) % 256);
  const differences = samples.map((sample, index) => (index % 12 < 3 ? sample : (sample - (samples[index - 3] ?? 0) + 256) % 256));
  return renderSource('/XObject<</Im 10 0 R>>', 'q 24 0 0 18 8 6 cm /Im Do Q', [
    {
      number: 10,
      body: flate(
        '/Type/XObject/Subtype/Image/Width 4/Height 3/ColorSpace/DeviceRGB/BitsPerComponent 8/DecodeParms<</Predictor 2/Colors 3/Columns 4>>',
        Uint8Array.from(differences),
      ),
    },
  ]);
};

// A page that draws two Flate DeviceGray images whose predictor rows differ from their rows (ISO 32000-1:2008, 7.4.4.3, Table 8): object 10, of 3,509 by 1 samples, under TIFF Predictor 2 of rows of 4,194,304 samples of 1 bit, 524,288 bytes, longer than its row; object 11, of 9 by 3 samples, under the PNG Up predictor of rows of 4 samples, shorter than its rows, the last of which holds 3 samples.
const predictorRowShapesSource = (): Uint8Array<ArrayBuffer> => {
  const samples = Array.from({ length: 27 }, (_, index) => (index * 29 + 7) % 256);
  const up = Array.from({ length: 7 }, (_, row) => [
    2,
    ...samples.slice(row * 4, row * 4 + 4).map((sample, column) => (sample - (row === 0 ? 0 : (samples[(row - 1) * 4 + column] ?? 0)) + 256) % 256),
  ]).flat();
  return renderSource('/XObject<</Long 10 0 R/Short 11 0 R>>', 'q 35 0 0 1 0 20 cm /Long Do Q q 9 0 0 3 4 4 cm /Short Do Q', [
    {
      number: 10,
      body: flate(
        '/Type/XObject/Subtype/Image/Width 3509/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/DecodeParms<</Predictor 2/BitsPerComponent 1/Columns 4194304>>',
        Uint8Array.from({ length: 524_288 }, (_, index) => (index * 37 + 11) % 256),
      ),
    },
    {
      number: 11,
      body: flate(
        '/Type/XObject/Subtype/Image/Width 9/Height 3/ColorSpace/DeviceGray/BitsPerComponent 8/DecodeParms<</Predictor 12/Columns 4>>',
        Uint8Array.from(up),
      ),
    },
  ]);
};

// A DeviceCMYK image of 24 by 16 samples in three colours, columns 0 to 6, 7 to 15 and 16 to 23, drawn enlarged over 36 by 24 pixels: its converter misses its cache for each colour it has not converted, 3 of its 384 cells, and its cache of twice the 384 cells, 1,024 slots, charges 16 bytes.
const cmykImageSource = (): Uint8Array<ArrayBuffer> => {
  const colours = [
    [10, 200, 30, 0],
    [180, 20, 90, 40],
    [0, 70, 160, 220],
  ] as const;
  const row = Array.from({ length: 24 }, (_, column) => colours[column < 7 ? 0 : column < 16 ? 1 : 2]).flat();
  return renderSource('/XObject<</Im 10 0 R>>', 'q 36 0 0 24 2 3 cm /Im Do Q', [
    {
      number: 10,
      body: flate(
        '/Type/XObject/Subtype/Image/Width 24/Height 16/ColorSpace/DeviceCMYK/BitsPerComponent 8',
        Uint8Array.from(Array.from({ length: 16 }, () => row).flat()),
      ),
    },
  ]);
};

// A scan of one component whose data units hold a DC difference each and end their AC coefficients at once.
const dcScan = (component: number, differences: ReadonlyArray<number>): Array<number> => [
  ...sos([[component, 0x00]]),
  ...entropyBytes(differences.map(difference => `${dcBits(difference)}0`).join('')),
];

// A baseline JPEG of 16 by 8 samples in three components coded in three scans of one component each, two data units in each, so that its coefficients are kept: 128 bytes for each of its 6 data units, charged for each of its 3 scans before its first row, and its 8 rows of 48 bytes (ITU-T T.81 (1992), A.2.2 and B.2.3).
const multiScanJpeg = (): Uint8Array =>
  Uint8Array.from([
    0xff,
    0xd8,
    ...Q_EIGHT,
    ...DC_CATEGORIES,
    ...AC_EOB,
    ...sof({
      height: 8,
      width: 16,
      components: [
        [1, 0x11, 0],
        [2, 0x11, 0],
        [3, 0x11, 0],
      ],
    }),
    ...dcScan(1, [20, -35]),
    ...dcScan(2, [-12, 30]),
    ...dcScan(3, [5, 9]),
    0xff,
    0xd9,
  ]);

// The JPEG above as a DeviceRGB image drawn enlarged over 32 by 16 pixels.
const jpegScansSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 32 0 0 16 4 7 cm /Im Do Q', [
    imageObject('/Width 16/Height 8/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode', multiScanJpeg()),
  ]);

// An 8 by 8 grey baseline JPEG behind ASCIIHexDecode, decoded whole before the JPEG is read, so that only its declared size is charged where it is opened.
const chainedJpegSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 16 0 0 16 4 7 cm /Im Do Q', [
    imageObject('/Width 8/Height 8/ColorSpace/DeviceGray/BitsPerComponent 8/Filter[/ASCIIHexDecode/DCTDecode]', latin1Bytes(`${imageJpeg(1).toHex()}>`)),
  ]);

// A grey baseline JPEG of 16 by 24 samples, three MCU rows of two 8 by 8 blocks, whose data is cut after 6 of its 8 entropy-coded bytes, inside MCU row 2: MCU rows 0 and 1 are charged, decoded and drawn, and row 2 is charged before its decoding fails.
const cutJpegSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 16 0 0 24 4 7 cm /Im Do Q', [
    imageObject(
      '/Width 16/Height 24/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/DCTDecode',
      dcJpeg({ width: 16, height: 24, differences: [20, -35, 50, -12, 9, 30] }).subarray(0, 155),
    ),
  ]);

// The same data units as a progressive JPEG in a DC scan and an AC scan whose blocks each hold only an end of block, whose data ends after the AC scan's header: the coefficients of its 6 data units, 128 bytes each, are charged for both scans, and its 24 rows of 16 bytes, which the DC scan gives, are charged and drawn (ITU-T T.81 (1992), G.1.2.1 and G.1.2.2).
const cutProgressiveJpegSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 16 0 0 24 4 7 cm /Im Do Q', [
    imageObject(
      '/Width 16/Height 24/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/DCTDecode',
      Uint8Array.of(
        0xff,
        0xd8,
        ...Q_EIGHT,
        ...DC_CATEGORIES,
        ...AC_EOB,
        ...sof({ height: 24, width: 16, components: [[1, 0x11, 0]], marker: 0xc2 }),
        ...sos([[1, 0x00]], [0, 0, 0]),
        ...entropyBytes([20, -35, 50, -12, 9, 30].map(dcBits).join('')),
        ...sos([[1, 0x00]], [1, 63, 0]),
      ),
    ),
  ]);

// The same JPEG whole, under a DecodeParms ColorTransform of -1, which ISO 32000-1:2008, 7.4.8, Table 13 does not define: the image is charged its data and refused before its headers are read.
const colorTransformJpegSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 16 0 0 24 4 7 cm /Im Do Q', [
    imageObject(
      '/Width 16/Height 24/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/DCTDecode/DecodeParms<</ColorTransform -1>>',
      dcJpeg({ width: 16, height: 24, differences: [20, -35, 50, -12, 9, 30] }),
    ),
  ]);

// A DeviceRGB baseline JPEG of 32 by 32 samples with 2 by 2 subsampled chroma, four MCUs of six data units, drawn onto 3 by 3 pixels: 3 cells along each axis span fewer than the 16 samples a chroma data unit covers, so it is decoded at full scale, charged its two MCU rows of 16 rows of 96 bytes, and reduced.
const reducedSubsampledJpegSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 3 0 0 3 4 7 cm /Im Do Q', [
    imageObject(
      '/Width 32/Height 32/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode',
      dcJpeg({ width: 32, height: 32, sampling: [0x22, 0x11, 0x11], differences: Array.from({ length: 24 }, (_, index) => ((index * 37) % 61) - 30) }),
    ),
  ]);

// A grey baseline JPEG of 16 by 16 samples drawn onto 2 by 2 pixels, decoded at an eighth of its size, with a Flate SMask of its declared size, object 11, whose 16 by 16 rows part from the image's 2 by 2: the mask is reduced onto a grid of its own, read from the one opening that charges its encoded bytes.
const eighthJpegSoftMaskSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 2 0 0 2 4 7 cm /Im Do Q', [
    imageObject(
      '/Width 16/Height 16/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/DCTDecode/SMask 11 0 R',
      dcJpeg({ width: 16, height: 16, differences: [20, -35, 50, -12] }),
    ),
    {
      number: 11,
      body: flate(
        '/Type/XObject/Subtype/Image/Width 16/Height 16/ColorSpace/DeviceGray/BitsPerComponent 8',
        Uint8Array.from({ length: 256 }, (_, index) => (index * 71 + 40) % 256),
      ),
    },
  ]);

// An unfiltered DeviceGray image of 16 by 16 samples drawn onto 2 by 2 pixels under a grey baseline JPEG SMask of its size, object 11, which is decoded at its full size to be read in step with the image, though the reduction alone would allow an eighth.
const fullJpegSoftMaskSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 2 0 0 2 4 7 cm /Im Do Q', [
    imageObject(
      '/Width 16/Height 16/ColorSpace/DeviceGray/BitsPerComponent 8/SMask 11 0 R',
      Uint8Array.from({ length: 256 }, (_, index) => (index * 71 + 40) % 256),
    ),
    {
      number: 11,
      body: streamBody(
        '/Type/XObject/Subtype/Image/Width 16/Height 16/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/DCTDecode',
        latin1Text(dcJpeg({ width: 16, height: 16, differences: [20, -35, 50, -12] })),
      ),
    },
  ]);

// The page of eighthJpegSoftMaskSource with a Matte on the SMask of the JPEG's size: a Matte is removed only beside a mask read row by row with its image (ISO 32000-1:2008, 11.6.5.3), so the JPEG is decoded and charged at its full 16 by 16 samples rather than at an eighth, and its mask is read in step with it.
const matteJpegSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 2 0 0 2 4 7 cm /Im Do Q', [
    imageObject(
      '/Width 16/Height 16/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/DCTDecode/SMask 11 0 R',
      dcJpeg({ width: 16, height: 16, differences: [20, -35, 50, -12] }),
    ),
    {
      number: 11,
      body: flate(
        '/Type/XObject/Subtype/Image/Width 16/Height 16/ColorSpace/DeviceGray/BitsPerComponent 8/Matte[0.25]',
        Uint8Array.from({ length: 256 }, (_, index) => (index * 71 + 40) % 256),
      ),
    },
  ]);

// An unfiltered DeviceGray image of 80 by 24 samples drawn over 40 by 24 points from the page's bottom left corner under the clip `0 0 4 2 re W n`: its cells reach rows 21 to 23 and the first 10 samples of each, and rows 0 to 20 above them are read and charged ROW_BYTES each but no cells.
const clippedImageRowsSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 0 0 4 2 re W n 40 0 0 24 0 0 cm /Im Do Q', [
    imageObject(
      '/Width 80/Height 24/ColorSpace/DeviceGray/BitsPerComponent 8',
      Uint8Array.from({ length: 1920 }, (_, index) => (index * 53 + 19) % 256),
    ),
  ]);

// An unfiltered DeviceGray image of 24 by 12 samples of 1 bit drawn reduced onto 6 by 3 pixels: a reduced image averages its samples as 8-bit codes, so its converter is built on 256 codes rather than its 2.
const reducedOneBitImageSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 6 0 0 3 4 9 cm /Im Do Q', [
    imageObject(
      '/Width 24/Height 12/ColorSpace/DeviceGray/BitsPerComponent 1',
      Uint8Array.from({ length: 36 }, (_, index) => (index * 97 + 13) % 256),
    ),
  ]);

// An unfiltered Indexed image of 12 by 8 samples of 2 bits over a DeviceRGB lookup of 4 colours, drawn reduced onto 4 by 2 pixels: its converter is built on its 4 indices, at its own 2 bits, though it is reduced, and each of its 8 rows charges its 12 samples as cells, one a sample, not one for each component of the colour it indexes.
const reducedIndexedImageSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 4 0 0 2 6 9 cm /Im Do Q', [
    imageObject(
      '/Width 12/Height 8/ColorSpace[/Indexed/DeviceRGB 3<FF000000FF000000FFC08040>]/BitsPerComponent 2',
      Uint8Array.from({ length: 24 }, (_, index) => (index * 71 + 29) % 256),
    ),
  ]);

// A stencil mask (ISO 32000-1:2008, 8.9.6.2) of 16 by 8 samples painted blue, enlarged over 32 by 16 pixels: each of its 8 rows charges its 16 samples as cells.
const stencilImageSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 0 0 1 rg 32 0 0 16 4 7 cm /Im Do Q', [
    imageObject(
      '/Width 16/Height 8/ImageMask true',
      Uint8Array.from({ length: 16 }, (_, index) => (index * 89 + 7) % 256),
    ),
  ]);

// An unfiltered DeviceGray image of 4 by 3 samples with a Decode array, drawn twice: its dictionary is read at its first paint only, the 2 items of its Decode are charged at each paint, and its declared 12 bytes are charged to the image budget once.
const twiceDrawnImageSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 16 0 0 12 4 4 cm /Im Do Q q 16 0 0 12 20 14 cm /Im Do Q', [
    imageObject(
      '/Width 4/Height 3/ColorSpace/DeviceGray/BitsPerComponent 8/Decode[1 0]',
      Uint8Array.from({ length: 12 }, (_, index) => (index * 53 + 19) % 256),
    ),
  ]);

// An unfiltered DeviceRGB image of 4 by 3 samples with a colour key Mask of 6 numbers, drawn twice: the 6 items of its colour key are read and charged at each paint.
const colourKeyImageSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 16 0 0 12 4 4 cm /Im Do Q q 16 0 0 12 20 14 cm /Im Do Q', [
    imageObject(
      '/Width 4/Height 3/ColorSpace/DeviceRGB/BitsPerComponent 8/Mask[0 99 0 255 0 255]',
      Uint8Array.from({ length: 36 }, (_, index) => (index * 53 + 19) % 256),
    ),
  ]);

// A DeviceN image of 3 by 1 samples of five colorants, whose tint transform is a Type 4 function, enlarged over 30 by 10 pixels: a converter of more than four components keeps no cache, so each of its 3 cells is charged CONVERSION_BYTES as it is converted.
const deviceNImageSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 30 0 0 10 5 5 cm /Im Do Q', [
    imageObject(
      '/Width 3/Height 1/ColorSpace[/DeviceN[/A/B/C/D/E]/DeviceGray 11 0 R]/BitsPerComponent 8',
      Uint8Array.of(10, 200, 30, 90, 250, 140, 20, 60, 180, 0, 75, 255, 5, 120, 33),
    ),
    { number: 11, body: streamBody('/FunctionType 4/Domain[0 1 0 1 0 1 0 1 0 1]/Range[0 1]', '{ add add add add 5 div }') },
  ]);

// A Flate DeviceRGB image of 200 by 200 samples in three colours, columns 0 to 49, 50 to 129 and 130 to 199, drawn at its size on a page of 200 by 200 points: its 40,000 cells size its row converter's cache at the most it takes, 65,536 slots, charged 1,024 bytes.
const largeRowCacheSource = (): Uint8Array<ArrayBuffer> => {
  const colours = [
    [200, 30, 10],
    [15, 160, 90],
    [40, 70, 230],
  ] as const;
  const row = Array.from({ length: 200 }, (_, column) => colours[column < 50 ? 0 : column < 130 ? 1 : 2]).flat();
  return onePage('/XObject<</Im 10 0 R>>', 'q 200 0 0 200 0 0 cm /Im Do Q', [
    {
      number: 10,
      body: flate(
        '/Type/XObject/Subtype/Image/Width 200/Height 200/ColorSpace/DeviceRGB/BitsPerComponent 8',
        Uint8Array.from(Array.from({ length: 200 }, () => row).flat()),
      ),
    },
  ]);
};

// One DeviceGray sample whose Filter, object 11, is two references to object 12, a name of 300 bytes that names no filter: each item is charged 16 bytes and the 256 bytes of the name it spells, and the image draws the placeholder.
const longFilterNameSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 4 0 0 4 2 2 cm /Im Do Q', [
    imageObject('/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter 11 0 R', Uint8Array.of(0x80)),
    { number: 11, body: '[12 0 R 12 0 R]' },
    { number: 12, body: `/${'A'.repeat(300)}` },
  ]);

// A Flate DeviceRGB image of 200 by 4 samples, each row the same 200 colours of a linear congruential sequence, drawn at its size: its 800 cells size its row converter's cache at 2,048 slots, and each colour that misses the cache, at its first sight or after another colour took its slot, is charged.
const rowCacheMissesSource = (): Uint8Array<ArrayBuffer> => {
  let state = 12_345;
  const row = Array.from({ length: 600 }, () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state % 256;
  });
  return onePage('/XObject<</Im 10 0 R>>', 'q 200 0 0 4 0 0 cm /Im Do Q', [
    {
      number: 10,
      body: flate('/Type/XObject/Subtype/Image/Width 200/Height 4/ColorSpace/DeviceRGB/BitsPerComponent 8', Uint8Array.from([row, row, row, row].flat())),
    },
  ]);
};

// One DeviceGray sample whose Decode is two names: its two items are charged before the first is found not to be a number, and the Decode is ignored with a warning.
const nonNumberDecodeSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 4 0 0 4 2 2 cm /Im Do Q', [
    imageObject('/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Decode[/a /b]', Uint8Array.of(0x80)),
  ]);

// One DeviceGray sample whose Filter's second item is a number: its two items are charged before the chain is read and refused, and the image draws the placeholder.
const nonNameFilterSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 4 0 0 4 2 2 cm /Im Do Q', [
    imageObject('/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter[/AHx 5]', latin1Bytes('80>')),
  ]);

// One ASCIIHexDecode DeviceGray sample whose DecodeParms refers to object 11, null, which counts as no item and is charged nothing.
const nullDecodeParmsSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 4 0 0 4 2 2 cm /Im Do Q', [
    imageObject('/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/AHx/DecodeParms 11 0 R', latin1Bytes('80>')),
    { number: 11, body: 'null' },
  ]);

// One DeviceGray sample drawn as a square turned 45° about the device point (10, 10), a pixel corner, its half-diagonals 0.7 pixel: its box covers 4 pixels, whose centres lie 1 pixel from the corner along both axes, outside the square, so their centres are charged and tested and nothing of the image is read.
const uncoveredImageSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 0.7 0.7 -0.7 0.7 10 19.3 cm /Im Do Q', [
    imageObject('/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', Uint8Array.of(0x80)),
  ]);

// Two images whose Separation spaces, one an image's own ColorSpace and one its soft mask's, are distinct arrays: the first image's 3 bits a sample are not drawn and the mask's codes are read as grey, so no tint is evaluated, and each space's tint transform is charged for its build, one byte for each value of each object its function reader reads, which it builds once. The image's transform is object 12, a stitching function of three references to object 11, a Type 2 function: 19 for object 12 and 10 for object 11, 29. The mask's is a direct stitching function of two references to object 11: 15 for its own values and 10 for object 11, 25.
const tintTransformBuildsSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</A 10 0 R/B 13 0 R>>', 'q 4 0 0 4 2 2 cm /A Do Q q 4 0 0 4 10 2 cm /B Do Q', [
    imageObject('/Width 1/Height 1/ColorSpace[/Separation/SpotA/DeviceGray 12 0 R]/BitsPerComponent 3', Uint8Array.of(0x80)),
    { number: 11, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>' },
    { number: 12, body: '<</FunctionType 3/Domain[0 1]/Functions[11 0 R 11 0 R 11 0 R]/Bounds[0.25 0.5]/Encode[0 1 0 1 0 1]>>' },
    imageObject('/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/SMask 14 0 R', Uint8Array.of(0x40), 13),
    imageObject(
      '/Width 1/Height 1/ColorSpace[/Separation/SpotB/DeviceGray<</FunctionType 3/Domain[0 1]/Functions[11 0 R 11 0 R]/Bounds[0.5]/Encode[0 1 0 1]>>]/BitsPerComponent 8',
      Uint8Array.of(0xc0),
      14,
    ),
  ]);

// A transparency group form whose BBox [2 3 32 23] is 30 by 20 pixels, filling a rectangle of 10 by 7 in it.
const GROUP_FORM: TestObject = {
  number: 10,
  body: streamBody('/Type/XObject/Subtype/Form/BBox[2 3 32 23]/Group<</S/Transparency>>', '0 0 1 rg 5 6 10 7 re f'),
};

// An alpha soft mask whose group's BBox [0 0 36 25] is 36 by 25 pixels, opaque over its left 20 columns.
const ALPHA_MASK = '/Sm<</SMask<</S/Alpha/G 11 0 R>>>>';
const ALPHA_MASK_FORM: TestObject = {
  number: 11,
  body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 36 25]/Group<</S/Transparency>>', '0 g 0 0 20 25 re f'),
};

// The group drawn at ca 0.5, composited as a unit: its frame charged 256 bytes, its buffer over the BBox's 600 pixels charged as composited as it is allocated, and its dirty box, the fill's 70 pixels, as it is composited back.
const groupBufferSource = (): Uint8Array<ArrayBuffer> => renderSource('/ExtGState<</Half<</ca 0.5>>>>/XObject<</Fm 10 0 R>>', '/Half gs /Fm Do', [GROUP_FORM]);

// A fill of 17 by 9 under Multiply over a red fill, each of its 153 pixels charged once more as composited for its blend (ISO 32000-1:2008, 11.3.5).
const blendPaintSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/ExtGState<</Mul<</BM/Multiply>>>>', '1 0 0 rg 0 0 40 30 re f /Mul gs 0 0 1 rg 4 5 17 9 re f');

// The group of `groupBufferSource` drawn at alpha 1 under Multiply, which buffers it as at ca 0.5, its dirty box charged once more for its blend as it is composited back.
const blendGroupSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/ExtGState<</Mul<</BM/Multiply>>>>/XObject<</Fm 10 0 R>>', '/Mul gs /Fm Do', [GROUP_FORM]);

// The group of `groupBufferSource` made isolated and drawn at alpha 1, which buffers it as at ca 0.5 (11.4.5).
const isolatedGroupSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Fm 10 0 R>>', '/Fm Do', [
    { number: 10, body: streamBody('/Type/XObject/Subtype/Form/BBox[2 3 32 23]/Group<</S/Transparency/I true>>', '0 0 1 rg 5 6 10 7 re f') },
  ]);

// The non-isolated group of `groupBufferSource` at ca 0.5, its fill under Multiply: the buffer's 600 pixels charged once more as it takes in its backdrop and 2,400 bytes of group alpha reserved, the fill's 70 pixels once more for its blend, and its dirty box once more as its backdrop is removed when it is composited back (11.4.8).
const nonIsolatedBackdropSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/ExtGState<</Half<</ca 0.5>>>>/XObject<</Fm 10 0 R>>', '1 0 0 rg 0 0 40 30 re f /Half gs /Fm Do', [
    {
      number: 10,
      body: streamBody(
        '/Type/XObject/Subtype/Form/BBox[2 3 32 23]/Group<</S/Transparency>>/Resources<</ExtGState<</Mul<</BM/Multiply>>>>>>',
        '/Mul gs 0 0 1 rg 5 6 10 7 re f',
      ),
    },
  ]);

// The non-isolated group of `nonIsolatedBackdropSource` drawn under Hue: its dirty box charged 2 bytes a pixel more for its blend as it is composited back.
const blendedBackdropGroupSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/ExtGState<</Half<</ca 0.5/BM/Hue>>>>/XObject<</Fm 10 0 R>>', '1 0 0 rg 0 0 40 30 re f /Half gs /Fm Do', [
    {
      number: 10,
      body: streamBody(
        '/Type/XObject/Subtype/Form/BBox[2 3 32 23]/Group<</S/Transparency>>/Resources<</ExtGState<</Mul<</BM/Multiply>>>>>>',
        '/Mul gs 0 0 1 rg 5 6 10 7 re f',
      ),
    },
  ]);

// The group drawn at alpha 1 under the alpha mask, which buffers it: the charges of `groupBufferSource` and of the mask in `alphaMaskSource`, and the dirty box charged a second time as it is composited back, for its multiplication by the mask.
const maskedGroupSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(`/ExtGState<<${ALPHA_MASK}>>/XObject<</Fm 10 0 R>>`, '/Sm gs /Fm Do', [GROUP_FORM, ALPHA_MASK_FORM]);

// A fill of 17 by 9 in group 13, which D turns on, whose View usage, object 51, turns it off and is named by a usage application dictionary with Event Print: the print mode reads object 51 to note the state that application would give, which it does not apply (ISO 32000-1:2008, 8.11.4.5).
const printUsageApplicationSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[13 0 R]/D<</AS[<</Event/Print/Category[/View]/OCGs[13 0 R]>>]>>>>>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 40 30]/Resources<</Properties<</G 13 0 R>>>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', '/OC /G BDC 0 0 1 rg 4 5 17 9 re f EMC') },
        { number: 13, body: '<</Type/OCG/Name(G)/Usage<</View 51 0 R>>>>' },
        { number: 51, body: `<</ViewState/OFF/Pad(${'x'.repeat(3000)})>>` },
      ],
    },
  ]).bytes;

// A fill of 17 by 9 under the alpha mask: the mask's frame charged 256 bytes, its buffer of 900 pixels charged as composited as it is allocated and again as it is reduced to bytes, 256 bytes for the mask kept, and the fill's band of 153 pixels charged once more for its multiplication by the mask.
const alphaMaskSource = (): Uint8Array<ArrayBuffer> => renderSource(`/ExtGState<<${ALPHA_MASK}>>`, '/Sm gs 0 0 1 rg 4 5 17 9 re f', [ALPHA_MASK_FORM]);

// A rectangle filled and stroked 2 wide under the alpha mask and knocked out, the union of the fill's and the stroke's bands charged once more for its multiplication by the mask.
const maskedKnockoutSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(`/ExtGState<<${ALPHA_MASK}>>`, '/Sm gs 1 0 0 rg 0 0 1 RG 2 w 6 6 14 10 re B', [ALPHA_MASK_FORM]);

// The alpha mask set under a clip off the page, so that its box holds no pixel: its frame charged and 256 bytes for the mask kept with no bytes, its group's content discarded.
const emptyMaskSource = (): Uint8Array<ArrayBuffer> => renderSource(`/ExtGState<<${ALPHA_MASK}>>`, 'q 45 5 5 5 re W n /Sm gs Q', [ALPHA_MASK_FORM]);

// A luminosity soft mask whose group in `space` fills grey over part of its BBox [1 1 33 23], its buffer of 704 pixels filled with the backdrop BC first, under a fill of 30 by 20 whose 600 pixels are all multiplied by the mask, since BC's luminosity is not 0 outside the BBox. Converting BC charges nothing; an ICCBased space charges its profile as the colour resolver does.
const luminosityMaskSource = (space: string, objects: ReadonlyArray<TestObject> = []): Uint8Array<ArrayBuffer> =>
  renderSource('/ExtGState<</Lm<</SMask<</S/Luminosity/G 12 0 R/BC[0.2 0.4 0.6]>>>>>>', '/Lm gs 0 0 1 rg 3 2 30 20 re f', [
    { number: 12, body: streamBody(`/Type/XObject/Subtype/Form/BBox[1 1 33 23]/Group<</S/Transparency/CS${space}>>`, '0.8 0.8 0.8 rg 2 2 12 12 re f') },
    ...objects,
  ]);

// Two graphics states whose alpha soft masks share one Type 2 transfer function, object 13, charged once for its build, what its object counts as it is read, and for each of its 256 evaluations as a tint transform's are, the second mask reading the table kept.
const transferFunctionSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '/ExtGState<</A<</SMask<</S/Alpha/G 11 0 R/TR 13 0 R>>>>/B<</SMask<</S/Alpha/G 11 0 R/TR 13 0 R>>>>>>',
    '/A gs 0 0 1 rg 4 5 17 9 re f /B gs 6 6 4 4 re f',
    [ALPHA_MASK_FORM, { number: 13, body: '<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>' }],
  );

// An alpha soft mask whose Type 2 transfer function is a direct dictionary, charged for its build, what the dictionary counts, before the build, and for each of its 256 evaluations.
const directTransferSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/ExtGState<</Sm<</SMask<</S/Alpha/G 11 0 R/TR<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>>>>>>>', '/Sm gs 0 0 1 rg 4 5 17 9 re f', [
    ALPHA_MASK_FORM,
  ]);

// An alpha soft mask whose transfer function's program leaves no output, so that its first evaluation fails, charged for its build, what its object and its data count as they are read, all 256 of its evaluations before the first runs and FAILED_EVALUATION_BYTES beside them, and the mask fails, the fill drawn unmasked.
const failedTransferSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/ExtGState<</Sm<</SMask<</S/Alpha/G 11 0 R/TR 13 0 R>>>>>>', '/Sm gs 0 0 1 rg 4 5 17 9 re f', [
    ALPHA_MASK_FORM,
    { number: 13, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ pop }') },
  ]);

// An alpha soft mask whose transfer function's program pushes 100 values onto the input, past the calculator's stack limit, so that its first evaluation fails with `calculator-stack-values`, charged for its build, what its object and its data count as they are read, all 256 of its evaluations before the first runs and FAILED_EVALUATION_BYTES beside them, and the mask fails, the fill drawn unmasked.
const stackLimitTransferSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/ExtGState<</Sm<</SMask<</S/Alpha/G 11 0 R/TR 13 0 R>>>>>>', '/Sm gs 0 0 1 rg 4 5 17 9 re f', [
    ALPHA_MASK_FORM,
    { number: 13, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', `{${' 1'.repeat(100)} }`) },
  ]);

// Two alpha soft masks sharing the transfer function of failedTransferSource, the first charged for its build, its 256 evaluations and FAILED_EVALUATION_BYTES, and the second refused by the failure kept, building and charging nothing more.
const keptFailedTransferSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '/ExtGState<</Sm<</SMask<</S/Alpha/G 11 0 R/TR 13 0 R>>>>/Sn<</SMask<</S/Alpha/G 11 0 R/TR 13 0 R>>>>>>',
    '/Sm gs 0 0 1 rg 4 5 17 9 re f /Sn gs 4 15 17 9 re f',
    [ALPHA_MASK_FORM, { number: 13, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ pop }') }],
  );

// A Type 2 transfer function with an entry the function reader ignores, an array of 26,300 zeros, which alone count 4,208,000 bytes, more than the 4 MiB building a transfer function may count.
const PAST_BYTES_TRANSFER = `<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1/Pad[${'0 '.repeat(26_300)}]>>`;

// An alpha soft mask whose transfer function is PAST_BYTES_TRANSFER as a direct dictionary, refused before it is built and charged what the dictionary counts, so that the mask fails, the fill drawn unmasked.
const directTransferPastBytesSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(`/ExtGState<</Sm<</SMask<</S/Alpha/G 11 0 R/TR${PAST_BYTES_TRANSFER}>>>>>>`, '/Sm gs 0 0 1 rg 4 5 17 9 re f', [ALPHA_MASK_FORM]);

// An alpha soft mask whose transfer function is PAST_BYTES_TRANSFER as object 13, charged what the object counts as the build reads it and then refused, so that the mask fails, the fill drawn unmasked.
const transferPastBytesSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/ExtGState<</Sm<</SMask<</S/Alpha/G 11 0 R/TR 13 0 R>>>>>>', '/Sm gs 0 0 1 rg 4 5 17 9 re f', [
    ALPHA_MASK_FORM,
    { number: 13, body: PAST_BYTES_TRANSFER },
  ]);

// An alpha soft mask whose direct transfer function, a stitching function whose ignored array of 26,190 zeros counts just under 4 MiB, names its one subfunction, a calculator stream: the function is counted before its build, so that the subfunction's object takes the count past 4 MiB and the build is refused without reading the stream's data, the fill drawn unmasked.
const directTransferPastBuildSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    `/ExtGState<</Sm<</SMask<</S/Alpha/G 11 0 R/TR<</FunctionType 3/Domain[0 1]/Functions[15 0 R]/Bounds[]/Encode[0 1]/Pad[${'0 '.repeat(26_190)}]>>>>>>>>`,
    '/Sm gs 0 0 1 rg 4 5 17 9 re f',
    [ALPHA_MASK_FORM, { number: 15, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', `{${' '.repeat(1000)}}`) }],
  );

// A luminosity soft mask set under a triangular clip whose mask maxRenderBytes 2000 refuses: the mask's frame charged 256 bytes before that clip is looked up, nothing more of the mask read and nothing under the clip drawn, then a fill of 3 by 3 outside the clip.
const lostMaskSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/ExtGState<</M<</SMask<</S/Luminosity/G 12 0 R>>>>>>', 'q 0 0 m 40 0 l 0 30 l h W n /M gs 1 0 0 rg 0 0 40 30 re f Q 0 1 0 rg 36 26 3 3 re f', [
    { number: 12, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 40 30]/Group<</S/Transparency/CS/DeviceGray>>', '0.6 g 0 0 40 30 re f') },
  ]);

// The group of `groupBufferSource` at ca 0.5 with its BBox and fill moved off the page, so that its box holds no pixel: its frame charged 256 bytes before its clip is looked up, and no buffer granted.
const emptyGroupSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/ExtGState<</Half<</ca 0.5>>>>/XObject<</Fm 10 0 R>>', '/Half gs /Fm Do', [
    { number: 10, body: streamBody('/Type/XObject/Subtype/Form/BBox[100 100 130 120]/Group<</S/Transparency>>', '0 0 1 rg 105 106 10 7 re f') },
  ]);

// A luminosity soft mask on a page 40.5 points wide, its last pixel column half on it, whose group's fill to x 40.7 crosses the page's right side inside that column: the fill is clipped to the page box, as every paint is, and charged as such a clip is.
const maskPageSideSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '/ExtGState<</Pm<</SMask<</S/Luminosity/G 30 0 R>>>>>>',
    '/Pm gs 1 0 0 rg -5 -5 60 60 re f',
    [{ number: 30, body: streamBody('/Type/XObject/Subtype/Form/BBox[-5 -5 60 60]/Group<</S/Transparency/CS/DeviceGray>>', '1 g 0 0 40.7 30 re f') }],
    '0 0 40.5 30',
  );

const maskImageOffPageSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '/ExtGState<</Pm<</SMask<</S/Luminosity/G 30 0 R>>>>>>',
    '/Pm gs 1 0 0 rg -5 -5 60 60 re f',
    [
      {
        number: 30,
        body: streamBody(
          '/Type/XObject/Subtype/Form/BBox[0 0 10.8 5]/Group<</S/Transparency/CS/DeviceGray>>/Resources<</XObject<</Im 31 0 R>>>>',
          '0.1 0 0 5 10.85 0 cm /Im Do',
        ),
      },
      { number: 31, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', '\u00ff') },
    ],
    '0 0 10.8 5',
  );

// A luminosity mask set under a clip of 10 by 10, whose group draws a grey image of 40 by 30 samples over the whole page: the image is read, covered and composited over the 100 pixels of the mask's buffer alone.
const maskImageInBufferSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/ExtGState<</Pm<</SMask<</S/Luminosity/G 30 0 R>>>>>>', '3 15 10 10 re W n /Pm gs 1 0 0 rg 0 0 40 30 re f', [
    {
      number: 30,
      body: streamBody(
        '/Type/XObject/Subtype/Form/BBox[0 0 40 30]/Group<</S/Transparency/CS/DeviceGray>>/Resources<</XObject<</Im 31 0 R>>>>',
        '40 0 0 30 0 0 cm /Im Do',
      ),
    },
    { number: 31, body: streamBody('/Type/XObject/Subtype/Image/Width 40/Height 30/ColorSpace/DeviceGray/BitsPerComponent 8', '\u00b0'.repeat(1200)) },
  ]);

const maskThinRowSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '/ExtGState<</Pm<</SMask<</S/Luminosity/G 30 0 R>>>>>>',
    '/Pm gs 1 0 0 rg -5 -5 60 60 re f',
    [
      {
        number: 30,
        body: streamBody('/Type/XObject/Subtype/Form/BBox[-5 -5 60 60]/Group<</S/Transparency/CS/DeviceGray>>', '1 g -1 -1 12 2 re -1 -1 12 2 re f'),
      },
    ],
    '0 0 10 0.007',
  );

// The mask of `maskPageSideSource` whose group fills and strokes as one object a rectangle whose right side, at x 40.8, lies inside the page's last pixel column: while a mask's group is drawn the two parts are cut to the page box before they are scanned, and charged as such a clip is, where scanned over the clip's whole pixels they would be left as they are.
const maskKnockoutSideSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '/ExtGState<</Pm<</SMask<</S/Luminosity/G 30 0 R>>>>>>',
    '/Pm gs 1 0 0 rg -5 -5 60 60 re f',
    [
      {
        number: 30,
        body: streamBody('/Type/XObject/Subtype/Form/BBox[-5 -5 60 60]/Group<</S/Transparency/CS/DeviceGray>>', '1 g 1 G 0.1 w 30 5 10.8 20 re B'),
      },
    ],
    '0 0 40.5 30',
  );

// A Type 3 glyph described with d1, shown at 10 points from (2, 3) under the alpha mask, whose four rectangles cover 15, 24, 14 and 6 pixels and widen the union of its paths to 15, 54, 108 and 156 pixels: each band charged as it is united and the union each time it grows, beside drawing each rectangle and compositing the union through the mask once.
const d1MaskUnionSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(`/ExtGState<<${ALPHA_MASK}>>/Font<</T 10 0 R>>`, '/Sm gs 0.2 0.6 0.4 rg BT /T 10 Tf 2 3 Td (a) Tj ET', [
    {
      number: 10,
      body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 12 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<<>>>>',
    },
    ALPHA_MASK_FORM,
    { number: 12, body: streamBody('', '1000 0 0 0 1000 1000 d1 0 0 500 300 re f 300 200 600 400 re f 100 500 200 700 re f 1000 1000 300 200 re f') },
  ]);

// An alpha soft mask whose Type 3 transfer function stitches two direct Type 2 functions that both name object 14, an array, as C0: the build charges what object 14 counts each time a function reads it, twice, and then the 256 evaluations.
const stitchedTransferSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/ExtGState<</Sm<</SMask<</S/Alpha/G 11 0 R/TR 13 0 R>>>>>>', '/Sm gs 0 0 1 rg 4 5 17 9 re f', [
    ALPHA_MASK_FORM,
    {
      number: 13,
      body: '<</FunctionType 3/Domain[0 1]/Functions[<</FunctionType 2/Domain[0 1]/C0 14 0 R/C1[0]/N 1>> <</FunctionType 2/Domain[0 1]/C0 14 0 R/C1[0.5]/N 1>>]/Bounds[0.5]/Encode[0 1 0 1]>>',
    },
    { number: 14, body: '[1]' },
  ]);

// An alpha soft mask whose Type 4 transfer function's program is ASCIIHexDecode data: the build charges the bytes the filter writes as it writes them and what the stream counts beyond them, then the 256 evaluations.
const filteredTransferSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/ExtGState<</Sm<</SMask<</S/Alpha/G 11 0 R/TR 13 0 R>>>>>>', '/Sm gs 0 0 1 rg 4 5 17 9 re f', [
    ALPHA_MASK_FORM,
    { number: 13, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]/Filter/ASCIIHexDecode', `${latin1Bytes('{ 1 exch sub }').toHex()}>`) },
  ]);

// An alpha soft mask whose transfer function is a direct Type 2 dictionary of two inputs, set twice through one graphics state: the first read charges what the dictionary counts and refuses it, evaluating nothing, and the second finds the refusal kept and charges nothing more, both fills drawn unmasked.
const refusedDirectTransferSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '/ExtGState<</Sm<</SMask<</S/Alpha/G 11 0 R/TR<</FunctionType 2/Domain[0 1 0 1]/C0[1]/C1[0]/N 1>>>>>>>>',
    '/Sm gs 0 0 1 rg 4 5 17 9 re f /Sm gs 4 15 17 9 re f',
    [ALPHA_MASK_FORM],
  );

// A luminosity soft mask whose group is in DeviceGray, with a DefaultGray in the group's own resources that is a Separation whose tint transform is a Type 2 function, object 15: the group's space resolved through it, the transform's build charged as object 15 is read, and BC [0.3] converted through it, charged as one evaluation.
const defaultGrayMaskSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/ExtGState<</Lm<</SMask<</S/Luminosity/G 12 0 R/BC[0.3]>>>>>>', '/Lm gs 0 0 1 rg 3 2 30 20 re f', [
    {
      number: 12,
      body: streamBody(
        '/Type/XObject/Subtype/Form/BBox[1 1 33 23]/Group<</S/Transparency/CS/DeviceGray>>/Resources<</ColorSpace<</DefaultGray[/Separation/Spot/DeviceRGB 15 0 R]>>>>',
        '0.8 g 2 2 12 12 re f',
      ),
    },
    { number: 15, body: '<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[0 0.5 1]/N 1>>' },
  ]);

// An ASCIIHexDecode DeviceGray image of 5 by 3 samples, decoded as chunks as its rows are read, each chunk charged as it is decoded.
const hexImageSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 20 0 0 12 6 9 cm /Im Do Q', [
    imageObject(
      '/Width 5/Height 3/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/ASCIIHexDecode',
      latin1Bytes('1E 5A 96 D2 0F 3C 78 B4 F0 2D 69 A5 E1 4B 87>'),
    ),
  ]);

// An ASCIIHexDecode DeviceGray image of 40 by 6 samples whose data holds 3 rows and then a character that is not a hexadecimal digit: the 120 bytes decoded before it are charged and yielded as the decoding fails, so its first 3 rows are drawn.
const damagedHexImageSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 40 0 0 24 0 3 cm /Im Do Q', [
    imageObject(
      '/Width 40/Height 6/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/ASCIIHexDecode',
      latin1Bytes(`${Uint8Array.from({ length: 120 }, (_, index) => (index * 53 + 19) % 256).toHex()}zz>`),
    ),
  ]);

// A stored deflate block (RFC 1951, 3.2.4), final or not, that declares `length` bytes and holds `data`.
const storedBlock = (final: boolean, length: number, data: Uint8Array): Array<number> => [
  final ? 1 : 0,
  length & 255,
  length >> 8,
  ~length & 255,
  (~length >> 8) & 255,
  ...data,
];

// A FlateDecode DeviceGray image of 1,000 by 80 samples whose zlib data holds a stored block of 40,000 bytes and then one that declares 40,000 and is cut after 30,000: the inflate fails holding a full chunk of 65,536 bytes and 4,464 more not yet yielded, which are charged and yielded before the damage is reported, so its first 70 rows are drawn.
const damagedFlateImageSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 40 0 0 30 0 0 cm /Im Do Q', [
    imageObject(
      '/Width 1000/Height 80/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/FlateDecode',
      Uint8Array.from([
        0x78,
        0x01,
        ...storedBlock(
          false,
          40_000,
          Uint8Array.from({ length: 40_000 }, (_, index) => (index * 53 + 19) % 256),
        ),
        ...storedBlock(
          true,
          40_000,
          Uint8Array.from({ length: 30_000 }, (_, index) => (index * 31 + 19) % 256),
        ),
      ]),
    ),
  ]);

// A RunLengthDecode DeviceGray image of 256 by 512 samples, 1,024 runs of 128 repeated bytes (ISO 32000-1:2008, 7.4.5) that decode to 131,072 bytes, drawn over 10 by 30 points under a clip of its top point: its rows are read only down to those the clip reaches, so only the first 64 KiB chunk of its data is decoded and charged.
const streamedImageSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 0 29 10 1 re W n 10 0 0 30 0 0 cm /Im Do Q', [
    imageObject(
      '/Width 256/Height 512/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/RunLengthDecode',
      Uint8Array.from({ length: 2049 }, (_, index) => (index === 2048 ? 128 : index % 2 === 0 ? 129 : (index * 37) % 256)),
    ),
  ]);

// A Flate DeviceRGB image of 6 by 4 samples with a Flate SMask, object 11, of `maskWidth` by `maskHeight` samples: one of the image's size is read row by row beside it, and one of another size is read and reduced onto a grid of its own, charged its rows and samples.
const softMaskSource = (maskWidth: number, maskHeight: number): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 30 0 0 20 5 5 cm /Im Do Q', [
    {
      number: 10,
      body: flate(
        '/Type/XObject/Subtype/Image/Width 6/Height 4/ColorSpace/DeviceRGB/BitsPerComponent 8/SMask 11 0 R',
        Uint8Array.from({ length: 72 }, (_, index) => (index * 29 + 3) % 256),
      ),
    },
    {
      number: 11,
      body: flate(
        `/Type/XObject/Subtype/Image/Width ${String(maskWidth)}/Height ${String(maskHeight)}/ColorSpace/DeviceGray/BitsPerComponent 8`,
        Uint8Array.from({ length: maskWidth * maskHeight }, (_, index) => (index * 71 + 40) % 256),
      ),
    },
  ]);

// The image of softMaskSource with an SMask, object 11, of 3 by 2 samples whose FlateDecode data has a zlib header of compression method 0 rather than 8 (RFC 1950, 2.2), so that no row of the mask is read and the image is drawn as the placeholder.
const damagedSoftMaskSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 30 0 0 20 5 5 cm /Im Do Q', [
    {
      number: 10,
      body: flate(
        '/Type/XObject/Subtype/Image/Width 6/Height 4/ColorSpace/DeviceRGB/BitsPerComponent 8/SMask 11 0 R',
        Uint8Array.from({ length: 72 }, (_, index) => (index * 29 + 3) % 256),
      ),
    },
    {
      number: 11,
      body: streamBody(
        '/Type/XObject/Subtype/Image/Width 3/Height 2/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/FlateDecode',
        latin1Text(Uint8Array.of(0x70, 0x01, 0, 0)),
      ),
    },
  ]);

// The image of softMaskSource, unfiltered and its data cut after its first row, with an unfiltered SMask of its size whose data is cut after its third: after the image's damage the mask is read on, each row charged, up to its third row, where its own damage is found.
const damagedImageSoftMaskSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 30 0 0 20 5 5 cm /Im Do Q', [
    {
      number: 10,
      body: streamBody(
        '/Type/XObject/Subtype/Image/Width 6/Height 4/ColorSpace/DeviceRGB/BitsPerComponent 8/SMask 11 0 R',
        latin1Text(Uint8Array.from({ length: 18 }, (_, index) => (index * 29 + 3) % 256)),
      ),
    },
    {
      number: 11,
      body: streamBody(
        '/Type/XObject/Subtype/Image/Width 6/Height 4/ColorSpace/DeviceGray/BitsPerComponent 8',
        latin1Text(Uint8Array.from({ length: 18 }, (_, index) => (index * 71 + 40) % 256)),
      ),
    },
  ]);

// The image of softMaskSource with an SMask, object 11, whose `entries` refuse it before any stream is read: an image drawn as the placeholder charges no row of its own or of its mask.
const refusedSoftMaskSource = (entries: string, data: Uint8Array): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 30 0 0 20 5 5 cm /Im Do Q', [
    {
      number: 10,
      body: flate(
        '/Type/XObject/Subtype/Image/Width 6/Height 4/ColorSpace/DeviceRGB/BitsPerComponent 8/SMask 11 0 R',
        Uint8Array.from({ length: 72 }, (_, index) => (index * 29 + 3) % 256),
      ),
    },
    { number: 11, body: streamBody(`/Type/XObject/Subtype/Image/Width 6/Height 4${entries}`, latin1Text(data)) },
  ]);

// A Type 3 font whose d1 glyph procedure, object 11, paints a DeviceRGB inline image of 2 by 2 samples, which ISO 32000-1:2008, 9.6.5, Table 113 does not allow there, so nothing of it is read or drawn.
const d1ColourImageSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/Font<</T 10 0 R>>', '1 0 0 rg BT /T 20 Tf 5 5 Td (a) Tj ET', [
    {
      number: 10,
      body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 11 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<<>>>>',
    },
    {
      number: 11,
      body: streamBody('', '1000 0 0 0 1000 1000 d1 q 1000 0 0 1000 0 0 cm BI /W 2 /H 2 /CS /RGB /BPC 8 /F /AHx ID 00FF0000FF0000FF0000FF00> EI Q'),
    },
  ]);

// A page that draws image 10, an unfiltered DeviceGray image of 2 by 1 samples with a Decode array, wholly off the page below and left of its corner: the image XObject is resolved from the page's resources and parsed, and nothing of its dictionary or its data is read.
const offPageImageSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</Im 10 0 R>>', 'q 2 0 0 2 -12 -12 cm /Im Do Q', [
    imageObject('/Width 2/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Decode[1 0]', Uint8Array.of(0x40, 0xc0)),
  ]);

// A page that draws image 20, one DeviceGray sample behind an indirect Filter array of 20,000 FlateDecode filters, object 21, and a DecodeParms array of as many empty dictionaries, object 22, a thousand times wholly off the page: each draw moves it 1,000 points left of and below the page, in form 30, which form 31 draws ten times, which the page draws ten times. Nothing of the image's dictionary is read, so objects 21 and 22 are never parsed.
const offPageImageArraysSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/XObject<</G 31 0 R>>', '/G Do\n'.repeat(10), [
    {
      number: 20,
      body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter 21 0 R/DecodeParms 22 0 R', 'x'),
    },
    { number: 21, body: `[${'/Fl'.repeat(20_000)}]` },
    { number: 22, body: `[${'<<>>'.repeat(20_000)}]` },
    {
      number: 30,
      body: streamBody(
        '/Type/XObject/Subtype/Form/BBox[-2000 -2000 2000 2000]/Resources<</XObject<</I 20 0 R>>>>',
        'q 1 0 0 1 -1000 -1000 cm /I Do Q\n'.repeat(10),
      ),
    },
    { number: 31, body: streamBody('/Type/XObject/Subtype/Form/BBox[-2000 -2000 2000 2000]/Resources<</XObject<</F 30 0 R>>>>', '/F Do\n'.repeat(10)) },
  ]);

// Two widgets that print, with NoView set and no appearance, whose field type Sig is found through a Parent chain of two steps, each charged PARENT_STEP_BYTES: the first through parent fields 11 and 12, read through references, and the second through direct dictionaries. A third widget whose chain reaches field 11, which the first kept, ends there without a charge.
const parentChainSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 40 30]/Resources<<>>/Contents 4 0 R/Annots[5 0 R 6 0 R 7 0 R]>>' },
        { number: 4, body: streamBody('', '0 0 1 rg 3 4 29 17 re f') },
        { number: 5, body: '<</Type/Annot/Subtype/Widget/Rect[2 2 12 8]/F 36/Parent 11 0 R>>' },
        { number: 6, body: '<</Type/Annot/Subtype/Widget/Rect[14 2 24 8]/F 36/Parent<</T(direct)/Parent<</FT/Sig/T(signatures)>>>>>>' },
        { number: 7, body: '<</Type/Annot/Subtype/Widget/Rect[26 2 36 8]/F 36/Parent 11 0 R>>' },
        { number: 11, body: '<</T(signer)/Parent 12 0 R>>' },
        { number: 12, body: '<</FT/Sig/T(signatures)>>' },
      ],
    },
  ]).bytes;

// A page 40 by 30 points filled blue, whose annotations are `widgets`, objects 5 onwards, each a printing NoView widget with no appearance whose Parent is the given object, beside `objects`.
const widgetsSource = (widgets: ReadonlyArray<number>, objects: ReadonlyArray<TestObject>): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 40 30]/Resources<<>>/Contents 4 0 R/Annots[${widgets.map((_, index) => `${String(5 + index)} 0 R`).join(' ')}]>>`,
        },
        { number: 4, body: streamBody('', '0 0 1 rg 3 4 29 17 re f') },
        ...widgets.map((parent, index) => ({
          number: 5 + index,
          body: `<</Type/Annot/Subtype/Widget/Rect[${String(2 + 12 * index)} 2 ${String(12 + 12 * index)} 8]/F 36/Parent ${String(parent)} 0 R>>`,
        })),
        ...objects,
      ],
    },
  ]).bytes;

// One widget whose Parent chain runs through parent fields 11, 12 and 13 and back to 12, none with a field type: the walk ends where it returns to 12, after 3 steps charged PARENT_STEP_BYTES each, and the widget is reported as not drawn.
const parentCycleSource = (): Uint8Array<ArrayBuffer> =>
  widgetsSource(
    [11],
    [
      { number: 11, body: '<</T(a)/Parent 12 0 R>>' },
      { number: 12, body: '<</T(b)/Parent 13 0 R>>' },
      { number: 13, body: '<</T(c)/Parent 12 0 R>>' },
    ],
  );

// A Square and a text field's widget whose AS refers to one name of 500 bytes, the one state of the appearance subdictionary both share, in a document that sets NeedAppearances: each annotation looks the state up once, and the widget once more for the warning.
const appearanceStatesSource = (): Uint8Array<ArrayBuffer> => {
  const state = 'S'.repeat(500);
  return Uint8Array.from(
    textPdfBytes({
      pages: [{ content: '', resources: '', entries: '/CropBox[0 0 40 30]/Annots[100 0 R 101 0 R]' }],
      objects: [
        { number: 100, body: '<</Type/Annot/Subtype/Square/Rect[2 2 12 8]/F 4/AS 102 0 R/AP<</N 103 0 R>>>>' },
        { number: 101, body: '<</Type/Annot/Subtype/Widget/FT/Tx/T(field)/Rect[14 2 24 8]/F 4/AS 102 0 R/AP<</N 103 0 R>>>>' },
        { number: 102, body: `/${state}` },
        { number: 103, body: `<</${state} 104 0 R>>` },
        { number: 104, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', '1 0 0 rg 0 0 10 10 re f') },
      ],
      catalog: '/AcroForm<</NeedAppearances true>>',
    }),
  );
};

// Three widgets over a chain of 1,025 parent fields, objects 11 to 1035, of which only 1035 has a field type, Sig: the first walks all 1,025, each step charged PARENT_STEP_BYTES, and keeps the type for the first 1,024 it read; the second, whose Parent is 1034, the last kept, takes it without a step, and the third, whose Parent is 1035, which was not kept, reads it in one step.
const keptParentsSource = (): Uint8Array<ArrayBuffer> =>
  widgetsSource(
    [11, 1034, 1035],
    Array.from({ length: 1025 }, (_, index) => ({
      number: 11 + index,
      body: index === 1024 ? '<</FT/Sig/T(signatures)>>' : `<</T(f${String(index)})/Parent ${String(12 + index)} 0 R>>`,
    })),
  );

// A shading painted twice with sh whose Function names itself, which cannot be built: the build charges a failed evaluation and the objects it read, and the second paint charges a failed evaluation again without building.
const failedShadingFunctionSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/Shading<</Sh 10 0 R>>', 'q 3 4 30 20 re W n /Sh sh /Sh sh Q', [
    { number: 10, body: '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 40 0]/Function 11 0 R>>' },
    { number: 11, body: '<</FunctionType 3/Domain[0 1]/Bounds[]/Encode[0 1]/Functions[11 0 R]>>' },
  ]);

// A shading painted twice with sh whose sampled Function decodes past the 4 MiB that building the functions of one shading may count: the decode stops there and the build is refused, charging the data decoded, a failed evaluation and the objects it read, and the second paint charges a failed evaluation again without building.
const refusedShadingBuildSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/Shading<</Sh 10 0 R>>', 'q 3 4 30 20 re W n /Sh sh /Sh sh Q', [
    { number: 10, body: '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 40 0]/Function 11 0 R>>' },
    {
      number: 11,
      body: streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[2]/BitsPerSample 8/Filter/RunLengthDecode', `${'\u0081\u0000'.repeat(32_769)}\u0080`),
    },
  ]);

// 13,108 triangles filled under a clip whose right side is at 1.5: each clips to 5 segments, so clipping the fill would hold 65,540 segments, past the 65,536 a path holds, and gives up after charging what it emitted.
const clippedFillLimitSource = (): Uint8Array<ArrayBuffer> => renderSource('', `0 0 1.5 30 re W n 1 0 0 rg ${'0.5 0 m 3 0.5 l 0.5 1 l h '.repeat(13_108)}f`);

// A page with a CropBox 10 by 6 whose content is 40 Tw operators without operands: the interpreter reports each as unreadable content, and the render forwards each warning and charges its detail's length.
const forwardedWarningsSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 40 30]/CropBox[0 0 10 6]/Resources<<>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', 'Tw '.repeat(40)) },
      ],
    },
  ]).bytes;

// A page whose Contents is [4 0 R 5 0 R], where object 4 does not parse and stream 5 fills a rectangle, so that the render reports the first item and goes on to read, interpret and draw the second (ISO 32000-1:2008, 7.8.2).
const unreadableContentsItemSource = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 40 30]/Resources<<>>/Contents[4 0 R 5 0 R]>>' },
        { number: 4, body: '<</A [ 1 2' },
        { number: 5, body: streamBody('', '1 0 0 rg 3 4 30 20 re f') },
      ],
    },
  ]).bytes;

// An axial shading painted three times with sh, whose Function, a calculator program, is built and evaluated at the first paint, and each later paint charges its evaluation again without running it.
const repeatedShadingSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/Shading<</Sh 10 0 R>>', 'q 3 4 30 20 re W n /Sh sh /Sh sh /Sh sh Q', [
    { number: 10, body: '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 40 0]/Function 11 0 R>>' },
    { number: 11, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{0.5 mul 0.25 add}') },
  ]);

// Form 11 drawn before and after a string of 200 glyphs of Helvetica, font 10, whose own arrays maxHeldBytes counts: under a maxHeldBytes of 30,000 the document's caches drop the form to make room for them, and the second Do parses it again.
const heldShownStringSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/Font<</F 10 0 R>>/XObject<</X 11 0 R>>', `/X Do BT /F 1 Tf 0 0 Td (${'a'.repeat(200)}) Tj ET /X Do`, [
    { number: 10, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    { number: 11, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', FILL) },
  ]);

// A text clip of `glyphs` copies of A in Helvetica, which has no program, so that each is kept as its box: beside the 1,181 bytes the font counts (768, 15 for its key direct:3.0:4631, 9 for Helvetica, and 389 for its Subtype Type1), 28,765 copies pass the 4,718,592 bytes of path renderPage lets a page's clips keep when they are shown, and 28,764 leave 115 bytes, which `then` may pass.
const clipPathsSource = (glyphs: number, then = ''): Uint8Array<ArrayBuffer> =>
  renderSource(
    '/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 65/Widths[667]>>>>',
    `BT 7 Tr /F1 1 Tf (${'A'.repeat(glyphs)}) Tj ET ${then}`,
  );

// A clip of one glyph (164 bytes) in a font whose Differences names a code, which counts 1,556 bytes and one for each byte of its BaseFont (768, 15 for its key direct:3.0:4631, 389 for its Subtype Type1, and 384 for the codes its Differences names), under a bound of 34,944 bytes, which a BaseFont of 33,224 bytes fills exactly, so that one of 33,225 passes it by one.
const clipFontOptions: RenderPageOptions = { keptStateScaleBytes: 248_491 };
const clipFontSource = (bytes: number): Uint8Array<ArrayBuffer> =>
  renderSource(
    `/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/${'N'.repeat(bytes)}/FirstChar 65/LastChar 65/Widths[667]/Encoding<</Differences[65/A]>>>>>>`,
    'BT 7 Tr /F1 12 Tf 4 4 Td (A) Tj ET 0 0 40 30 re f',
  );

// A clip of one glyph (164 bytes) in a Type 0 font written directly in the page's resources whose descendant's direct CIDSystemInfo has an Ordering of `bytes` bytes and whose direct descriptor a Flags string of as many, under a bound of 3,460 bytes. The font counts 3,095 bytes and two for each byte of `bytes`: 768, 15 for its key direct:3.0:4631, 3 for Cid, 389 for its Subtype Type0, 768 for the CIDSystemInfo dictionary and its Ordering, and 1,152 for the descriptor dictionary, its Flags and its MissingWidth; so 100 bytes fit with one byte to spare, and 101 pass the bound by one.
const clipFontStringsOptions: RenderPageOptions = { keptStateScaleBytes: 24_605 };
const clipFontStringsSource = (bytes: number): Uint8Array<ArrayBuffer> =>
  renderSource(
    `/Font<</F1<</Type/Font/Subtype/Type0/BaseFont/Cid/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType0/BaseFont/Cid/CIDSystemInfo<</Registry(Adobe)/Ordering(${'O'.repeat(bytes)})/Supplement 0>>/FontDescriptor<</Type/FontDescriptor/FontName/Cid/Flags(${'F'.repeat(bytes)})/MissingWidth 5>>/DW 1000>>]>>>>`,
    'BT 7 Tr /F1 12 Tf 4 4 Td <0001> Tj ET 0 0 40 30 re f',
  );

// One A shown in each of 1,025 simple fonts with no program, each given directly in the resources with a Differences array of five entries, so that the last font's entry is made in place of the one used least recently, which charges nothing.
const keptFontEntriesSource = (): Uint8Array<ArrayBuffer> => {
  const fonts = Array.from({ length: 1025 }, (_, index) => index);
  return renderSource(
    `/Font<<${fonts.map(index => `/F${String(index)}<</Type/Font/Subtype/Type1/BaseFont/Box${String(index)}/Encoding<</Differences[65/A/B/C/D]>>/FirstChar 65/LastChar 65/Widths[500]>>`).join('')}>>`,
    `BT ${fonts.map(index => `/F${String(index)} 1 Tf (A) Tj`).join(' ')} ET`,
  );
};

// A Type 0 font with no program whose W has a c [ … ] group, a duplicate single for CID 2, two overlapping ranges and a group whose second entry is CID 65,536, which is not built, and whose W2 has a group of two entries and a range: 7 W entries and 3 W2 entries.
const cidWidthsSource = (): Uint8Array<ArrayBuffer> =>
  onePage('/Font<</F1 10 0 R>>', 'BT /F1 10 Tf 10 100 Td <0001000200030019FFFF> Tj ET', [
    { number: 10, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[11 0 R]>>' },
    {
      number: 11,
      body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 1000/W[1[500 600 700] 2[650] 10 30 400 20 40 450 65535[800 900]]/W2[1[-1000 250 880 -900 300 800] 5 9 -950 500 880]>>',
    },
  ]);

// A Type 0 font with no program under GB-EUC-H, a predefined CMap that gives its own CIDSystemInfo, whose descendant's CIDSystemInfo is object 31, naming its Ordering, (GB1), as object 30: the font's load reads object 31 and notes object 30, which no read of its text needs.
const predefinedOrderingSource = (): Uint8Array<ArrayBuffer> =>
  onePage('/Font<</F1 10 0 R>>', 'BT /F1 10 Tf 10 100 Td <0041> Tj ET', [
    {
      number: 10,
      body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/GB-EUC-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo 31 0 R/DW 1000>>]>>',
    },
    { number: 30, body: '(GB1)' },
    { number: 31, body: '<</Registry(Adobe)/Ordering 30 0 R/Supplement 0>>' },
  ]);

// GB-EUC-H as a CMap provider serves it for predefinedOrderingSource: its own CIDSystemInfo, Adobe-GB1-0, and each two-byte code mapped to the CID of its value.
const gbEucProvider = {
  cmap: (name: string): Uint8Array | undefined =>
    name === 'GB-EUC-H'
      ? latin1Bytes(
          '/CIDSystemInfo 3 dict dup begin /Registry (Adobe) def /Ordering (GB1) def /Supplement 0 def end def /CMapName /GB-EUC-H def 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 begincidrange <0000> <FFFF> 0 endcidrange',
        )
      : undefined,
};

// A page with a fill and no Annots, which `editAnnotations` sets to a copy holding annotations.
const editedAnnotationsSource = (): Uint8Array<ArrayBuffer> => onePage('', FILL, []);

// A Square annotation with no appearance whose OC entry names missing object 9000 + index.
const editedAnnotation = (index: number) =>
  pdfDictionary(
    new PdfDictionaryEntries([
      [latin1Bytes('Type'), pdfName('Annot')],
      [latin1Bytes('Subtype'), pdfName('Square')],
      [latin1Bytes('F'), pdfInteger(4)],
      [latin1Bytes('Rect'), pdfArray([pdfInteger(0), pdfInteger(0), pdfInteger(5), pdfInteger(5)])],
      [latin1Bytes('OC'), pdfReference(9000 + index, 0)],
    ]),
  );

// Sets page 3 of `document` to a copy whose Annots array, written in the page dictionary, holds 20 such annotations.
const editAnnotations = (document: LoadedDocument): void => {
  const page = document.get(pdfReference(3, 0));
  assert(page.kind === 'dictionary', 'Object 3 must be the page.');
  document.set(
    pdfReference(3, 0),
    pdfDictionary(withEntry(page.entries, 'Annots', pdfArray(Array.from({ length: 20 }, (_, index) => editedAnnotation(index))))),
  );
};

// A Type 0 font whose Encoding and ToUnicode CMaps each name a parent stream through UseCMap: the page shows codes mapped by the child, by the parent, by the parent's notdef range alone and by neither, so lookups search the parent; the Encoding child adds a codespace range and repeats one of its parent's.
const useCMapChainSource = (): Uint8Array<ArrayBuffer> =>
  onePage('/Font<</F1 10 0 R>>', 'BT /F1 10 Tf 10 100 Td <80010041004290018002> Tj ET', [
    { number: 10, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding 12 0 R/DescendantFonts[11 0 R]/ToUnicode 14 0 R>>' },
    { number: 11, body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 1000>>' },
    {
      number: 12,
      body: streamBody(
        '/Type/CMap/UseCMap 13 0 R',
        '2 begincodespacerange <8000> <80FF> <0000> <00FF> endcodespacerange 2 begincidchar <8001> 7 <0041> 8 endcidchar',
      ),
    },
    {
      number: 13,
      body: streamBody(
        '/Type/CMap',
        '2 begincodespacerange <0000> <00FF> <9000> <90FF> endcodespacerange 1 begincidrange <0000> <00FF> 100 endcidrange 1 beginnotdefrange <9000> <90FF> 3 endnotdefrange',
      ),
    },
    { number: 14, body: streamBody('/UseCMap 15 0 R', '1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfchar <8001> <0058> endbfchar') },
    { number: 15, body: streamBody('', '1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfrange <0000> <00FF> <0000> endbfrange') },
  ]);

// Six fonts, two of each kind, that name in pairs one Widths of 300 items, one CharProcs of 300 entries, and one descendant of 305 entries, a direct W whose first group lists no width among them: each font's read charges the empty W group and nothing for the items of the Widths, of which it reads the first 256, and the first of each pair the entries past the 256th of the CharProcs, and of the descendant twice, as it is counted and as it is copied without its W.
const sharedFontValuesSource = (): Uint8Array<ArrayBuffer> => {
  const entries = Array.from({ length: 300 }, (_, index) => `/n${String(index)} 0`).join('');
  const simple = '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 65/Widths 20 0 R>>';
  const type3 = '<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs 21 0 R/FirstChar 65/LastChar 65/Widths[1]>>';
  const composite = '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[22 0 R]>>';
  return onePage(
    '/Font<</F1 10 0 R/F2 11 0 R/F3 12 0 R/F4 13 0 R/F5 14 0 R/F6 15 0 R>>',
    'BT /F1 10 Tf 10 100 Td (A) Tj /F2 10 Tf (A) Tj /F3 10 Tf /F4 10 Tf /F5 10 Tf <0001> Tj /F6 10 Tf <0001> Tj ET',
    [
      ...[simple, simple, type3, type3, composite, composite].map((body, index) => ({ number: 10 + index, body })),
      { number: 20, body: `[${'600 '.repeat(300)}]` },
      { number: 21, body: `<<${entries}>>` },
      {
        number: 22,
        body: `<</Type/Font/Subtype/CIDFontType0/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/W[0[]1[700]]${entries}>>`,
      },
    ],
  );
};

// Two Type 3 fonts that name one CharProcs, object 21, which editedCharProcs replaces before the call.
const editedCharProcsSource = (): Uint8Array<ArrayBuffer> => {
  const font = '<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs 21 0 R/FirstChar 65/LastChar 65/Widths[1]>>';
  return onePage('/Font<</F1 10 0 R/F2 11 0 R>>', 'BT /F1 10 Tf 10 100 Td (A) Tj /F2 10 Tf (A) Tj ET', [
    { number: 10, body: font },
    { number: 11, body: font },
    { number: 21, body: '<<>>' },
  ]);
};

// Gives object 21 of `document` 300 keys that the file does not hold: the first font's load charges the 44 entries past the 256th, and each font's load one byte for each of those 44 keys, which only the edit holds.
const editCharProcs = (document: LoadedDocument): void => {
  document.set(
    pdfReference(21, 0),
    pdfDictionary(new PdfDictionaryEntries(Array.from({ length: 300 }, (_, index) => [latin1Bytes(`n${String(index)}`), pdfInteger(0)]))),
  );
};

// An axial shading painted with sh inside a rectangular clip, whose Function is evaluated at 257 values of t, and each pixel of the clip charged as it is shaded.
const shadingSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '/Shading<</Sh<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 40 0]/Function<</FunctionType 2/Domain[0 1]/C0[0.1 0.8 0.3]/C1[0.9 0.4 0.2]/N 1>>>>>>',
    'q 3 4 30 20 re W n /Sh sh Q',
  );

// A radial shading extended at both ends, painted with sh inside a rectangular clip, whose Function is evaluated at 257 values of t.
const radialShadingSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '/Shading<</Sh<</ShadingType 3/ColorSpace/DeviceRGB/Coords[10 15 2 30 15 12]/Extend[true true]/Function<</FunctionType 2/Domain[0 1]/C0[0.1 0.8 0.3]/C1[0.9 0.4 0.2]/N 1>>>>>>',
    'q 3 4 30 20 re W n /Sh sh Q',
  );

// A function-based shading painted with sh inside a rectangular clip, whose calculator Function, giving x, y and x y, is evaluated at 33 by 33 points of its Domain.
const functionShadingSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/Shading<</Sh 10 0 R>>', 'q 3 4 30 20 re W n /Sh sh Q', [
    { number: 10, body: '<</ShadingType 1/ColorSpace/DeviceRGB/Matrix[40 0 0 30 0 0]/Function 11 0 R>>' },
    { number: 11, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1]', '{ 2 copy mul 3 1 roll }') },
  ]);

// The latin1 string of `bytes`.
const latin1Of = (bytes: ReadonlyArray<number>): string => bytes.map(byte => String.fromCodePoint(byte)).join('');
const MESH_FIELDS = '/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 40 0 30 0 1 0 1 0 1]';

// A free-form mesh painted with sh: two triangles across the page, the second formed by a vertex with flag 1, each vertex read and converted, each triangle drawn and each pixel of its box tested.
const freeFormMeshSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/Shading<</Sh 10 0 R>>', '/Sh sh', [
    {
      number: 10,
      body: streamBody(`/ShadingType 4${MESH_FIELDS}`, latin1Of([0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 255, 0, 0, 0, 255, 0, 0, 255, 1, 255, 255, 255, 255, 255])),
    },
  ]);

// A lattice-form mesh of two rows of three vertices painted with sh, its four cells drawn as eight triangles.
const latticeMeshSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/Shading<</Sh 10 0 R>>', '/Sh sh', [
    {
      number: 10,
      body: streamBody(
        `/ShadingType 5/VerticesPerRow 3${MESH_FIELDS.replace('/BitsPerFlag 8', '')}`,
        latin1Of([0, 0, 255, 0, 0, 128, 0, 0, 255, 0, 255, 0, 0, 0, 255, 0, 255, 255, 255, 0, 128, 255, 0, 255, 255, 255, 255, 255, 255, 255]),
      ),
    },
  ]);

// A Coons patch mesh painted with sh: a patch over the left half of the page, and one with flag 2 that continues it over the right half, each subdivided into a grid of triangles.
const patchMeshSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/Shading<</Sh 10 0 R>>', '/Sh sh', [
    {
      number: 10,
      body: streamBody(
        `/ShadingType 6${MESH_FIELDS}`,
        latin1Of(
          [
            [0, 0, 0, 0, 85, 0, 170, 0, 255, 43, 255, 85, 255, 128, 255, 128, 170, 128, 85, 128, 0, 85, 0, 43, 0],
            [0, 0, 0, 0, 0, 255, 255, 0, 255, 255, 0, 0],
            [2, 170, 0, 213, 0, 255, 0, 255, 85, 255, 170, 255, 255, 213, 255, 170, 255],
            [0, 255, 0, 255, 255, 255],
          ].flat(),
        ),
      ),
    },
  ]);

// A Coons patch mesh painted with sh: a patch 130 pixels wide whose right edge bows left, divided into 32 cells a side, and one 22 pixels wide that continues it through flag 6, read as 2, divided into 16, each side along its edge's own steps.
const unequalPatchMeshSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '/Shading<</Sh 10 0 R>>',
    '/Sh sh',
    [
      {
        number: 10,
        body: streamBody(
          '/ShadingType 6/ColorSpace/DeviceGray/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 255 0 255 0 1]',
          latin1Of(
            [
              [0, 0, 0, 0, 10, 0, 20, 0, 30, 43, 30, 87, 30, 130, 30, 110, 20, 110, 10, 130, 0, 87, 0, 43, 0, 0, 85, 170, 255],
              [6, 137, 0, 145, 0, 152, 0, 152, 10, 152, 20, 152, 30, 145, 30, 137, 30, 0, 128],
            ].flat(),
          ),
        ),
      },
    ],
    '0 0 152 30',
  );

// An axial shading in DeviceRGB painted with sh whose Function gives one output, which its first evaluation finds and the paint is skipped.
const mismatchedShadingSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/Shading<</Sh<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 40 0]/Function<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>>>>>', '/Sh sh');

// A path filled through a radial shading pattern whose Background paints where the shading does not and whose BBox clips both.
const shadingPatternSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '/Pattern<</P<</PatternType 2/Matrix[1 0 0 1 2 0]/Shading<</ShadingType 3/ColorSpace/DeviceRGB/Coords[10 15 2 20 15 8]/Background[0 0.5 0]/BBox[0 0 32 28]/Function<</FunctionType 2/Domain[0 1]/C0[0.1 0.8 0.3]/C1[0.9 0.4 0.2]/N 1>>>>>>>>',
    '/Pattern cs /P scn 1 1 38 28 re f',
  );

// A path filled through a coloured tiling pattern whose BBox is wider than its step, so that its copies overlap, and one filled through an uncoloured tiling pattern, each cell drawn once into a tile.
const tilingPatternSource = (): Uint8Array<ArrayBuffer> =>
  renderSource('/Pattern<</P 5 0 R/Q 6 0 R>>/ColorSpace<</U[/Pattern/DeviceRGB]>>', '/Pattern cs /P scn 1 1 38 18 re f /U cs 0 0 1 /Q scn 1 20 38 9 re f', [
    {
      number: 5,
      body: streamBody(
        '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 6 4]/XStep 4/YStep 4/Matrix[1 0 0 1 0.5 0]/Resources<<>>',
        '1 0 0 rg 0 0 3 3 re f 0 0 1 rg 3 1 3 3 re f',
      ),
    },
    { number: 6, body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 3 3]/XStep 5/YStep 3/Resources<<>>', '0 0 3 1 re f 1 0 1 3 re f') },
  ]);

// Twelve fills of 3 by 3 in a shading pattern whose lattice-form mesh of 20 by 20 vertices covers the page: the first two read the mesh, after which it is drawn over the whole page once and the others take their colours from there.
const repeatedMeshSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '/Pattern<</P 10 0 R>>',
    `/Pattern cs /P scn ${Array.from({ length: 12 }, (_, index) => `${String((index % 6) * 6 + 1)} ${String(Math.floor(index / 6) * 9 + 4)} 3 3 re f`).join(' ')}`,
    [
      { number: 10, body: '<</PatternType 2/Shading 11 0 R>>' },
      {
        number: 11,
        body: streamBody(
          `/ShadingType 5/VerticesPerRow 20${MESH_FIELDS.replace('/BitsPerFlag 8', '')}`,
          latin1Of(
            Array.from({ length: 400 }, (_, index) => {
              const column = index % 20;
              const row = Math.floor(index / 20);
              return [Math.round((column * 255) / 19), Math.round((row * 255) / 19), column * 13, row * 13, (column * 31 + row * 17) % 256];
            }).flat(),
          ),
        ),
      },
    ],
  );

// A path filled through a cell of 3000 by 3000 placed so that the page shows one copy's u 1000 to 1038, whose tile holds only the pixels the fill reaches; then a fill at ca 0 and one beyond the page through a cell of 600 by 600 repeated every 10, whose copies overlap, neither of which makes a tile.
const tilingPatternReachSource = (): Uint8Array<ArrayBuffer> =>
  renderSource(
    '/Pattern<</P 5 0 R/Q 6 0 R>>/ExtGState<</Z<</ca 0>>>>',
    '/Pattern cs /P scn 1 1 38 28 re f q /Z gs /Q scn 1 1 10 10 re f Q /Q scn -50 -50 10 10 re f',
    [
      {
        number: 5,
        body: streamBody(
          '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 3000 3000]/XStep 3000/YStep 3000/Matrix[1 0 0 1 -1000 -1000]/Resources<<>>',
          '0 0 1 rg 0 0 3000 3000 re f 1 0 0 rg 1000 1000 20 20 re f',
        ),
      },
      { number: 6, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 600 600]/XStep 10/YStep 10/Resources<<>>', '1 0 0 rg 0 0 600 600 re f') },
    ],
  );

// A page of 200 by 200, whose 40,000 pixels are more than the 16,384 the accumulating scan integrates at once, on which `paint` paints over the page. Each figure below is drawn under a maxRenderBytes that fits one row of its scan's scratch and not the whole box's, so that what the paint charges after its first scan is charged.
const rowScannedSource = (resources: string, paint: string, objects: ReadonlyArray<TestObject> = []): Uint8Array<ArrayBuffer> =>
  renderSource(resources, paint, objects, '0 0 200 200');

// A triangle filled and stroked 5 wide, whose stroke is scanned and charged after its fill.
const rowScannedFillStrokeSource = (): Uint8Array<ArrayBuffer> => rowScannedSource('', '5 w 10 10 m 190 30 l 30 190 l h B');

// A triangle filled through an axial shading pattern, which shades each pixel of the fill once its coverage is scanned.
const rowScannedShadingSource = (): Uint8Array<ArrayBuffer> =>
  rowScannedSource(
    '/Pattern<</P<</PatternType 2/Shading<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 200 0]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 0 1]/N 1>>/Extend[true true]>>>>>>',
    '/Pattern cs /P scn 0 0 m 200 0 l 0 200 l h f',
  );

// A triangle filled through a coloured tiling pattern, whose tile and copies are made once the fill's coverage is scanned.
const rowScannedTilingSource = (): Uint8Array<ArrayBuffer> =>
  rowScannedSource('/Pattern<</P 5 0 R>>', '/Pattern cs /P scn 0 0 m 200 0 l 0 200 l h f', [
    {
      number: 5,
      body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10/Resources<<>>', '1 0 0 rg 0 0 m 10 0 l 0 10 l h f'),
    },
  ]);

// A text clip of AB in Helvetica 150 points, which has no program, so that each glyph is kept as its box, and a fill of the page under it.
const rowScannedTextClipSource = (): Uint8Array<ArrayBuffer> =>
  rowScannedSource('/Font<</F<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>', 'BT /F 150 Tf 7 Tr 10 30 Td (AB) Tj ET 0 0 1 rg 0 0 200 200 re f');

// A triangular clip over the page, whose mask is scanned, and two fills under it.
const rowScannedMaskClipSource = (): Uint8Array<ArrayBuffer> =>
  rowScannedSource('', '0 0 m 200 0 l 0 200 l h W n 1 0 0 rg 0 0 200 200 re f 0 0 1 rg 50 50 m 150 60 l 60 150 l h f');

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex();
const hashBytes = async (entries: Readonly<Record<string, Uint8Array<ArrayBuffer>>>) =>
  Object.fromEntries(await Promise.all(Object.entries(entries).map(async ([name, bytes]) => [name, await sha256(bytes)] as const)));

const refusedForBytes = (run: () => void): boolean => {
  try {
    run();
    return false;
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError && error.reason === 'max-processed-bytes') {
      return true;
    }
    throw error;
  }
};

// Whether `run` is refused with max-glyphs; any other error is thrown on.
const refusedForGlyphs = (run: () => void): boolean => {
  try {
    run();
    return false;
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError && error.reason === 'max-glyphs') {
      return true;
    }
    throw error;
  }
};

// The smallest maxProcessedBytes `run` is not refused under, by bisection.
const smallestLimit = (run: (maxProcessedBytes: number) => void): number => {
  let low = 0;
  let high = 1 << 24;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (
      refusedForBytes(() => {
        run(middle);
      })
    ) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
};

type Input = Uint8Array | ReadonlyArray<Uint8Array>;

// The smallest maxProcessedBytes `input` loads under; loading charges no budget.
const loadCharge = (input: Input, options: LoadOptions = {}): number =>
  smallestLimit(maxProcessedBytes => loadDocument(input, { ...options, maxProcessedBytes }));

// Documents opened afresh for one measurement, and the call to measure on them.
interface Opened {
  readonly documents: ReadonlyArray<LoadedDocument>;
  readonly call: () => void;
}

// The processed bytes a call charges a budget that lists the documents it was opened with, after checking that a budget of exactly that many bytes lets it run and one byte fewer refuses it.
// `tail` is what the call charges after its last charge that can refuse it: the step past an image's last row, which a refusal ends without error, so a budget of `tail` bytes fewer lets the call run too, and one byte fewer than that refuses it.
const chargedOn = (open: () => Opened, tail = 0): number => {
  const run = (maxProcessedBytes?: number) => {
    const { documents, call } = open();
    const budget = createBudget(documents, maxProcessedBytes === undefined ? {} : { maxProcessedBytes });
    budget.run(() => {
      call();
      return undefined;
    });
    return budget.processedBytes.spent;
  };
  const spent = run();
  const limits = tail === 0 ? [spent, spent - 1] : [spent, spent - tail, spent - tail - 1];
  expect(
    limits.map(limit => refusedForBytes(() => run(limit))),
    'A budget of the charge must run the call and one byte fewer refuse it.',
  ).toStrictEqual(limits.map((_limit, index) => index === limits.length - 1));
  return spent;
};

// The processed bytes `call` charges a budget on a freshly loaded document, `tail` of them after its last charge that can refuse it.
const charged = (input: Input, call: (document: LoadedDocument) => void, tail = 0): number =>
  chargedOn(() => {
    const document = loadDocument(input);
    return {
      documents: [document],
      call: () => {
        call(document);
      },
    };
  }, tail);

const chargedFormWalk = (input: Input, limits: Pick<LoadOptions, 'maxObjectValues'> = {}): number =>
  chargedOn(() => {
    const document = loadDocument(input, { parsedObjectCacheBytes: 0, ...limits });
    return {
      documents: [document],
      call: () => {
        walkPaints(document, 0, () => undefined);
      },
    };
  });

// The processed bytes renderPage charges for the first page of `input` at 72 pixels per inch.
const rendered = (input: Input, options: RenderPageOptions = {}): number =>
  charged(input, document => {
    renderPage(document, 0, { size: PPI_72, ...options });
  });

// The budget renderPage charges for the first page of `input` at 72 pixels per inch, which it must draw without a warning.
const drawnBudget = (input: Input, options: RenderPageOptions = {}): Budget => {
  const document = loadDocument(input);
  const budget = createBudget([document]);
  const { warnings } = budget.run(() => renderPage(document, 0, { size: PPI_72, ...options }));
  expect(warnings, 'The page must be drawn without a warning.').toStrictEqual([]);
  return budget;
};

// The processed bytes renderPage charges for the first page of `input` at 72 pixels per inch, which it must draw without a warning.
const drawn = (input: Input, options: RenderPageOptions = {}): number => {
  const spent = rendered(input, options);
  expect(drawnBudget(input, options).processedBytes.spent, 'A budget must read what `rendered` reads.').toBe(spent);
  return spent;
};

// The image bytes renderPage charges a budget for the first page of `input` at 72 pixels per inch, the declared size of each image and mask it reads.
const drawnImageBytes = (input: Input): number => drawnBudget(input).imageBytes.spent;

// The processed bytes renderPage charges for the first page of `input` at 72 pixels per inch before it throws ResourceLimitError `reason`: a budget of the charge must meet that limit, and one byte fewer the processed-bytes limit.
const renderedUntil = (input: Input, reason: string, options: RenderPageOptions = {}): number => {
  const run = (maxProcessedBytes?: number) => {
    const document = loadDocument(input);
    const budget = createBudget([document], maxProcessedBytes === undefined ? {} : { maxProcessedBytes });
    try {
      budget.run(() => {
        renderPage(document, 0, { size: PPI_72, ...options });
        return undefined;
      });
      return { spent: budget.processedBytes.spent, reason: undefined };
    } catch (error: unknown) {
      if (!(error instanceof ResourceLimitError)) {
        throw error;
      }
      return { spent: budget.processedBytes.spent, reason: error.reason };
    }
  };
  const { spent, reason: met } = run();
  expect(
    [met, run(spent).reason, run(spent - 1).reason],
    'The call must meet its limit, under a budget of its charge too, and one byte fewer must refuse it.',
  ).toStrictEqual([reason, reason, 'max-processed-bytes']);
  return spent;
};

// The processed bytes of placing the first page of `source` into a loaded `target` and drawing it on the target's first page, which writes the placed objects into the target, charged to a budget that lists both.
const drawnPlacement = (source: Input, target: Input, options: PlacePageOptions = {}): number =>
  chargedOn(() => {
    const from = loadDocument(source);
    const into = loadDocument(target);
    return {
      documents: [from, into],
      call: () => {
        const form = placePage(into, from, 0, options);
        into.page(0).appendContent(content => {
          content.form(form, [1, 0, 0, 1, 0, 0]);
        });
      },
    };
  });

// The document with its content stream replaced and its page given another MediaBox.
const edited = (document: LoadedDocument): LoadedDocument => {
  document.replaceStreamData(pdfReference(4, 0), latin1Bytes('0.5 g 0 0 20 20 re f'), { filter: 'FlateDecode' });
  document.page(0).setBox('MediaBox', rect(pt(0), pt(0), pt(210), pt(210)));
  return document;
};

const conversionOptions = {
  sourceRgbProfile: srgbProfileBytes(),
  outputProfile: outputProfileBytes,
  outputIntent: { outputConditionIdentifier: 'Proof press', info: 'Synthetic CMYK' },
};

// The processed bytes of saving and reading a document whose image was converted before the budget started, with the warnings the save gives.
const convertedSave = (source: Uint8Array, options: SaveOptions, warnings: ReadonlyArray<string>): number =>
  chargedOn(() => {
    const document = loadDocument(source);
    convertToCmyk(document, conversionOptions);
    return {
      documents: [document],
      call: () => {
        const saved = document.save(options);
        expect(saved.warnings.map(warning => warning.code)).toStrictEqual(warnings);
        saved.toBytes();
      },
    };
  });

const inputs = {
  paintsSource: paintsSource(),
  convertedImageSource: convertedImageSource(),
  convertedImageFallbackSource: convertedImageFallbackSource(),
  sharedConversionSource: sharedConversionPage(),
  sharedPagesSource: sharedPagesSource(),
  matteSource: sharedPagesSource('/Matte[0 0 0]'),
  conversionFunctionsSource: conversionFunctionsSource(),
  smallMeshSource: smallMeshSource(),
  returningMeshSource: returningMeshSource(),
  sharedShadingsSource: sharedShadingsSource(),
  defaultShadingsSource: defaultShadingsSource(),
  shadingColorantsSource: shadingColorantsSource(),
  calibratedMaskSource: calibratedMaskSource(),
  chainedConversionSource: chainedConversionSource(),
  filteredImagesSource: filteredImagesSource(),
  inlineNamesSource: inlineNamesSource(),
  filterNamesSource: filterNamesSource(),
  inlineLzwAppearancesSource: inlineLzwAppearancesSource(),
  sharedAppearancesSource: sharedAppearancesSource(),
  sharedAnnotsSource: sharedAnnotsSource('/Resources<<>>'),
  pageDependentAnnotsSource: sharedAnnotsSource(''),
  utf8TextSource: utf8TextSource(),
  severalIntentsSource: severalIntentsSource(),
  javascriptNameTreeSource: javascriptNameTreeSource(),
  lzwFilterFoundSource: lzwFilterFoundSource(),
  xmpPacketSource: xmpPacketSource(),
  packetHeadersSource: packetHeadersSource(),
  keptFormContentSource: Uint8Array.from(keptFormContentPage(2_097_152, 2_097_152)),
  formContentPastBoundSource: Uint8Array.from(keptFormContentPage(2_097_152, 2_097_153)),
  textSource: textSource(),
  objectsSource: objectsSource(),
  twoObjectStreamsSource: twoObjectStreamsSource(),
  filtersSource: filtersSource(),
  unknownFilterSource: unknownFilterSource(),
  sharedParametersSource: sharedParametersSource(),
  parameterStringSource: parameterStringSource(),
  // Of one component, the image that names /Z ends at the first EI; of three, a second one follows it.
  unreachedSpaceSource: namedSpacesSource(
    ['/XObject<</F 9 0 R>>/Font<</A 6 0 R/B 7 0 R>>', ''],
    'BI /W 4 /H 1 /BPC 8 /CS /Z ID abcd EI%xxxx EI BI /W 1 /H 1 /BPC 8 /CS /G ID a EI',
  ),
  comparedSpacesSourceA: namedSpacesSource(['/XObject<</F 9 0 R>>/Font<</A 6 0 R/B 7 0 R>>', '/XObject<</F 9 0 R>>'], 'BI /W 1 /H 1 /BPC 8 /CS /Z ID ab\nEI'),
  comparedSpacesSourceB: namedSpacesSource(['/XObject<</F 9 0 R>>/Font<</A 6 0 R/B 7 0 R>>', '/XObject<</F 9 0 R>>'], 'BI /W 1 /H 1 /BPC 8 /CS /Z ID ab\rEI'),
  // Of one component, the data of the image ends before a hexadecimal string that cannot be read.
  readElsewhereSourceA: namedSpacesSource(
    ['/XObject<</F 9 0 R>>', '/XObject<</F 9 0 R>>/Properties<</A 1>>'],
    'BI /W 4 /H 1 /BPC 8 /CS /Z ID abcd EI<ggg>\nEI',
  ),
  readElsewhereSourceB: namedSpacesSource(
    ['/XObject<</F 9 0 R>>', '/XObject<</F 9 0 R>>/Properties<</A 2>>'],
    'BI /W 4 /H 1 /BPC 8 /CS /Z ID abcd EI<ggg>\rEI',
  ),
  sharedMaskSource: sharedMaskSource(),
  inheritingGlyphsSource: inheritingGlyphsSource(),
  refusedPredictorSource: refusedPredictorSource(),
  arrayFilterObjectStreamSource: arrayFilterObjectStreamSource(),
  arrayFilterFontSource: arrayFilterFontSource(trueTypeProgram()),
  imageRowsSource: imageRowsSource(),
  unfilteredImageRowsSource: unfilteredImageRowsSource(),
  failedPredictorImageSource: failedPredictorImageSource(),
  trailerStepImageSource: trailerStepImageSource(),
  dctImageRowsSource: dctImageRowsSource(),
  colorSpaceRangeImageSource: colorSpaceRangeImageSource(),
  wrongLengthSource: wrongLengthSource(),
  operatorArraysSource: operatorArraysSource(),
  narrowedClipsSource: narrowedClipsSource(),
  overriddenMoveSource: overriddenMoveSource(),
  lineWithoutPointSource: lineWithoutPointSource(),
  colorantTextSource: colorantTextSource(),
  overprintedTextSource: overprintedTextSource(),
  groupedTextSource: groupedTextSource(),
  sharedPatternSpaceSource: sharedPatternSpaceSource(),
  blankRunSource: blankRunSource(),
  keywordBlanksSource: keywordBlanksSource(),
  missingEndobjSource: missingEndobjSource(),
  afterLastEndstreamSource: afterLastEndstreamSource(),
  junkBeforeHeaderSource: junkBeforeHeaderSource(),
  startxrefBeforeTailSource: startxrefBeforeTailSource(),
  blankBeforeSectionSource: blankBeforeSectionSource(),
  correctedAcrossBlanksSource: correctedAcrossBlanksSource(),
  paddedLengthSource: paddedLengthSource(),
  tintsSource: tintsSource(),
  sharedColorantsSource: sharedColorantsSource(),
  colorantNamesSource: colorantNamesSource(),
  interleavedObjectStreamsSource: interleavedObjectStreamsSource(),
  tintsInObjectStreamsSource: tintsInObjectStreamsSource(),
  longNamesSource: longNamesSource(),
  namesPastSharedSource: namesPastSharedSource(),
  longNamesPastBoundSource: longNamesPastBoundSource(),
  unusedLongNamesSource: unusedLongNamesSource(),
  rangeSource: rangeSource(),
  sharedHybridSource: sharedHybridSource(),
  unusedTableSource: unusedTableSource(),
  sharedCategoriesSource: sharedCategoriesSource(),
  conversionCategoriesSource: conversionCategoriesSource(),
  deviceNColorantsSource: deviceNColorantsSource(),
  sharedFunctionArraysSource: sharedFunctionArraysSource(),
  manyTintsSource: manyTintsSource(),
  cubicTintSource: cubicTintSource(),
  xrefLengthSource: xrefLengthSource(),
  longStringSource: longStringSource(),
  heldLoadSource: heldLoadSource(),
  pollStringSource: pollStringSource(),
  recoverySource: recoverySource(),
  recoverySharedSpansSource: recoverySharedSpansSource(),
  inlineSource: inlineSource(),
  glyphProcedureTextSource: glyphProcedureTextSource(),
  graphicsStateOperandsSource: graphicsStateOperandsSource(),
  imageSource: imageSource(),
  placeSource: placeSource(),
  indirectContentsSource: indirectContentsSource(),
  targetSource: targetSource(),
  toleratedFormSource: toleratedFormSource(),
  damagedBoxSource: damagedBoxSource(),
  ownResourcesSource: ownResourcesSource(),
  compareSourceA: compareSource('en', '0.5 g', ['0 0 1 rg\n10 10 30 30 re f', '1 0 0 rg 50 50 20 20 re f']),
  compareSourceB: compareSource('de', '0.25 g', ['0 0 1 rg', '10 10 30 30 re f\n1 0 0 rg 50 50 20 20 re f']),
  compareSharedSourceA: compareSharedSource(6),
  compareSharedSourceB: compareSharedSource(7),
  compareAgainSourceA: compareAgainSource(false),
  compareAgainSourceB: compareAgainSource(true),
  comparePairedSourceA: comparePairedSource(false),
  comparePairedSourceB: comparePairedSource(true),
  compareEditedSourceA: compareEditedSource(true),
  compareEditedSourceB: compareEditedSource(false),
  compareSharedAfterEditSourceA: compareSharedAfterEditSource(false),
  compareSharedAfterEditSourceB: compareSharedAfterEditSource(true),
  compareEncodedSourceA: compareEncodedSource('616263>'),
  compareEncodedSourceB: compareEncodedSource('61 6263>'),
  pngRows: Uint8Array.from(pngRows),
  jpeg: Uint8Array.from(imageJpeg(3)),
  sourceRgbProfile: Uint8Array.from(conversionOptions.sourceRgbProfile),
  outputProfile: Uint8Array.from(conversionOptions.outputProfile),
  rectangleFillSource: rectangleFillSource(),
  curveFillSource: curveFillSource(),
  tallCombFillSource: tallCombFillSource(),
  wideCombFillSource: wideCombFillSource(),
  overlappingFillSource: overlappingFillSource(),
  rectangleClipsSource: rectangleClipsSource(),
  maskClipsSource: maskClipsSource(),
  trueTypeProgram: Uint8Array.from(trueTypeProgram()),
  trueTypeTextSource: trueTypeTextSource(trueTypeProgram()),
  compositeGlyphSource: compositeGlyphSource(trueTypeProgram()),
  damagedGlyphsSource: damagedGlyphsSource(),
  textClipSource: textClipSource(trueTypeProgram()),
  textClipReadAgainSource: textClipReadAgainSource(),
  longNameTextClipSource: textClipReadAgainSource(true),
  untrackedFormsSource: untrackedFormsSource(),
  malformedCopyrightSource: malformedCopyrightSource(),
  sharedProfileSource: sharedProfileSource(),
  profileGroupsSource: profileGroupsSource(),
  reparsedColorantSource: reparsedColorantSource(),
  parentFieldEditSource: parentFieldEditSource(),
  providerAskedAgainSource: providerAskedAgainSource(),
  providerEmbedsProgramSource: providerEmbedsProgramSource(trueTypeProgram()),
  defaultSpaceNameFormsSource: defaultSpaceNameFormsSource(),
  cachedSpaceDepthSource: cachedSpaceDepthSource(),
  keptProfileIndexedSource: keptProfileIndexedSource(),
  keptAfterBuildDropSource: keptAfterBuildDropSource(),
  keptOverDroppedBaseSource: keptOverDroppedBaseSource(),
  tintBuildRoutesSource: tintBuildRoutesSource(),
  refusedReparsedSource: refusedReparsedSource(),
  refusedReparsedShadingSource: refusedReparsedShadingSource(),
  keptGraphicsStatesSource: keptGraphicsStatesSource(),
  cffTextSource: cffTextSource(cffProgram()),
  providedFontSource: providedFontSource(),
  providedSymbolProgram: Uint8Array.from(providedSymbolProgram()),
  providedSymbolSource: providedSymbolSource(),
  tintSource: tintSource(),
  shadingSource: shadingSource(),
  radialShadingSource: radialShadingSource(),
  functionShadingSource: functionShadingSource(),
  freeFormMeshSource: freeFormMeshSource(),
  latticeMeshSource: latticeMeshSource(),
  patchMeshSource: patchMeshSource(),
  unequalPatchMeshSource: unequalPatchMeshSource(),
  repeatedMeshSource: repeatedMeshSource(),
  mismatchedShadingSource: mismatchedShadingSource(),
  shadingPatternSource: shadingPatternSource(),
  tilingPatternSource: tilingPatternSource(),
  tilingPatternReachSource: tilingPatternReachSource(),
  rowScannedFillStrokeSource: rowScannedFillStrokeSource(),
  rowScannedShadingSource: rowScannedShadingSource(),
  editedAnnotationsSource: editedAnnotationsSource(),
  rowScannedTilingSource: rowScannedTilingSource(),
  rowScannedTextClipSource: rowScannedTextClipSource(),
  rowScannedMaskClipSource: rowScannedMaskClipSource(),
  repeatedShadingSource: repeatedShadingSource(),
  heldShownStringSource: heldShownStringSource(),
  keptFontEntriesSource: keptFontEntriesSource(),
  cidWidthsSource: cidWidthsSource(),
  useCMapChainSource: useCMapChainSource(),
  sharedFontValuesSource: sharedFontValuesSource(),
  editedCharProcsSource: editedCharProcsSource(),
  largeCidWidthsSource: largeCidPage(0),
  largeCidVerticalMetricsSource: largeCidPage(1),
  largeCollectionCidSource: largeCollectionCidPage(),
  predefinedOrderingSource: predefinedOrderingSource(),
  longFilterNameSource: longFilterNameSource(),
  rowCacheMissesSource: rowCacheMissesSource(),
  nonNumberDecodeSource: nonNumberDecodeSource(),
  nonNameFilterSource: nonNameFilterSource(),
  nullDecodeParmsSource: nullDecodeParmsSource(),
  uncoveredImageSource: uncoveredImageSource(),
  tintTransformBuildsSource: tintTransformBuildsSource(),
  groupBufferSource: groupBufferSource(),
  blendPaintSource: blendPaintSource(),
  blendGroupSource: blendGroupSource(),
  isolatedGroupSource: isolatedGroupSource(),
  nonIsolatedBackdropSource: nonIsolatedBackdropSource(),
  blendedBackdropGroupSource: blendedBackdropGroupSource(),
  maskedGroupSource: maskedGroupSource(),
  alphaMaskSource: alphaMaskSource(),
  printUsageApplicationSource: printUsageApplicationSource(),
  maskedKnockoutSource: maskedKnockoutSource(),
  emptyMaskSource: emptyMaskSource(),
  luminosityMaskSource: luminosityMaskSource('/DeviceRGB'),
  iccLuminosityMaskSource: luminosityMaskSource('[/ICCBased 14 0 R]', [{ number: 14, body: flate('/N 3', srgbProfileBytes()) }]),
  transferFunctionSource: transferFunctionSource(),
  failedTransferSource: failedTransferSource(),
  stackLimitTransferSource: stackLimitTransferSource(),
  directTransferSource: directTransferSource(),
  keptFailedTransferSource: keptFailedTransferSource(),
  directTransferPastBytesSource: directTransferPastBytesSource(),
  transferPastBytesSource: transferPastBytesSource(),
  directTransferPastBuildSource: directTransferPastBuildSource(),
  lostMaskSource: lostMaskSource(),
  emptyGroupSource: emptyGroupSource(),
  stitchedTransferSource: stitchedTransferSource(),
  filteredTransferSource: filteredTransferSource(),
  refusedDirectTransferSource: refusedDirectTransferSource(),
  defaultGrayMaskSource: defaultGrayMaskSource(),
  d1MaskUnionSource: d1MaskUnionSource(),
  maskPageSideSource: maskPageSideSource(),
  maskImageOffPageSource: maskImageOffPageSource(),
  maskImageInBufferSource: maskImageInBufferSource(),
  maskThinRowSource: maskThinRowSource(),
  maskKnockoutSideSource: maskKnockoutSideSource(),
  clipPathsGlyphsSource: clipPathsSource(28_765),
  clipPathsNodeSource: clipPathsSource(28_764, `0 0 m ${Array.from({ length: 8 }, (_, index) => `${String(index + 1)} ${String(index % 2)} l`).join(' ')} W n`),
  clipFontNameFillingSource: clipFontSource(33_224),
  clipFontNamePastSource: clipFontSource(33_225),
  clipFontStrings100Source: clipFontStringsSource(100),
  clipFontStrings101Source: clipFontStringsSource(101),
  strokeSource: strokeSource(),
  roundJoinedStrokeSource: roundJoinedStrokeSource(),
  farRoundJoinSource: farRoundJoinSource(),
  clippedKnockoutSource: clippedKnockoutSource(),
  shadingFunctionArraySource: shadingFunctionArraySource(),
  dashedStrokeSource: dashedStrokeSource(),
  thinStrokeSource: thinStrokeSource(),
  unevenThinStrokeSource: unevenThinStrokeSource(),
  tightCurveStrokeSource: tightCurveStrokeSource(),
  curveStrokeSource: curveStrokeSource(),
  segmentLimitSource: segmentLimitSource(),
  flateRgbImageSource: flateRgbImageSource(),
  reducedGrayImageSource: reducedGrayImageSource(),
  reducedRowImageSource: reducedRowImageSource(),
  oneBitImageSource: oneBitImageSource(),
  predictorImageSource: predictorImageSource(),
  tiffPredictorImageSource: tiffPredictorImageSource(),
  predictorRowShapesSource: predictorRowShapesSource(),
  cmykImageSource: cmykImageSource(),
  jpegScansSource: jpegScansSource(),
  chainedJpegSource: chainedJpegSource(),
  hexImageSource: hexImageSource(),
  streamedImageSource: streamedImageSource(),
  softMaskSource: softMaskSource(6, 4),
  smallSoftMaskSource: softMaskSource(3, 2),
  damagedSoftMaskSource: damagedSoftMaskSource(),
  damagedImageSoftMaskSource: damagedImageSoftMaskSource(),
  undecodableSoftMaskSource: refusedSoftMaskSource(
    '/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/JPXDecode',
    Uint8Array.of(0, 0, 0, 12, 0x6a, 0x50, 0x20, 0x20),
  ),
  rgbSoftMaskSource: refusedSoftMaskSource(
    '/ColorSpace/DeviceRGB/BitsPerComponent 8',
    Uint8Array.from({ length: 72 }, (_, index) => (index * 71 + 40) % 256),
  ),
  rgbSoftMaskEntriesSource: refusedSoftMaskSource(
    '/ColorSpace/DeviceRGB/BitsPerComponent 8/Decode[0 1]/Matte[0 0 0]',
    Uint8Array.from({ length: 72 }, (_, index) => (index * 71 + 40) % 256),
  ),
  d1ColourImageSource: d1ColourImageSource(),
  cutJpegSource: cutJpegSource(),
  cutProgressiveJpegSource: cutProgressiveJpegSource(),
  colorTransformJpegSource: colorTransformJpegSource(),
  reducedSubsampledJpegSource: reducedSubsampledJpegSource(),
  eighthJpegSoftMaskSource: eighthJpegSoftMaskSource(),
  fullJpegSoftMaskSource: fullJpegSoftMaskSource(),
  parentChainSource: parentChainSource(),
  parentCycleSource: parentCycleSource(),
  appearanceStatesSource: appearanceStatesSource(),
  keptParentsSource: keptParentsSource(),
  offPageImageArraysSource: offPageImageArraysSource(),
  offPageImageSource: offPageImageSource(),
  matteJpegSource: matteJpegSource(),
  clippedImageRowsSource: clippedImageRowsSource(),
  reducedOneBitImageSource: reducedOneBitImageSource(),
  reducedIndexedImageSource: reducedIndexedImageSource(),
  stencilImageSource: stencilImageSource(),
  twiceDrawnImageSource: twiceDrawnImageSource(),
  colourKeyImageSource: colourKeyImageSource(),
  deviceNImageSource: deviceNImageSource(),
  largeRowCacheSource: largeRowCacheSource(),
  damagedHexImageSource: damagedHexImageSource(),
  damagedFlateImageSource: damagedFlateImageSource(),
  repeatedGlyphSource: repeatedGlyphSource(trueTypeProgram()),
  textClipGlyphsSource: textClipGlyphsSource(trueTypeProgram()),
  textClipMaskSource: textClipMaskSource(trueTypeProgram()),
  textClipApproximatedSource: textClipApproximatedSource(trueTypeProgram()),
  sharedFontProgramSource: sharedFontProgramSource(trueTypeProgram()),
  evictedFontProgramSource: evictedFontProgramSource(),
  evictedClipProgramSource: evictedClipProgramSource(),
  evictedClipProvided: Uint8Array.from(paddedTrueTypeProgram(EVICTED_CLIP_PADDING)),
  failedShadingFunctionSource: failedShadingFunctionSource(),
  refusedShadingBuildSource: refusedShadingBuildSource(),
  clippedFillLimitSource: clippedFillLimitSource(),
  forwardedWarningsSource: forwardedWarningsSource(),
  unreadableContentsItemSource: unreadableContentsItemSource(),
  reloadedFontSource: reloadedFontSource(),
  reloadedProgramSource: reloadedProgramSource(),
  heldProgramSource: heldProgramSource(),
  heldCidToGidSource: heldCidToGidSource(),
  heldCidToGidWidthsSource: heldCidToGidWidthsSource(),
  heldTintSource: heldTintSource(),
  droppedTextSource: droppedTextSource(),
  restoredFontsSource: restoredFontsSource(RESTORED_FONTS_CONTENT),
  restoredNumberSource: restoredFontsSource(RESTORED_NUMBER_CONTENT),
  sharedCMapProblemsSource: sharedCMapProblemsSource(),
  sharedActualTextSource: sharedActualTextSource(),
  smallTextSource: smallTextSource(),
  pageEdgeClipSource: pageEdgeClipSource(),
  capHeightSource: capHeightSource(),
  reusedTagsSource: reusedTagsSource(),
  editedFontSource: editedFontSource(),
  recordAfterEditSource: recordAfterEditSource(),
  reusedRecordEditedSource: reusedRecordEditedSource(),
  editLogSource: editLogSource(),
  directFontValuesSource: directFontValuesSource(),
  readRangeGapSource: readRangeGapSource(),
  pastBoundPadSource: pastBoundFontSource(PAST_BOUND_PAD_FONT, false),
  pastBoundFormSource: pastBoundFontSource(PAST_BOUND_W_FONT, true),
  addedPastListedSource: addedPastListedSource(),
  droppedRecordsSource: droppedRecordsSource(10_725),
  forgottenRecordSource: droppedRecordsSource(10_726),
  directFontFormSource: directFontFormSource(),
  unsharedNamesSource: unsharedNamesSource(),
  writtenFontFormSource: writtenFontFormSource(),
  incomparableFontSource: incomparableFontSource(),
  keptChainsSource: keptChainsSource(4096),
  chargedChainSource: keptChainsSource(4097),
  inheritedTintSource: inheritedTintSource(4096, 'after'),
  unplacedFormsSource: unplacedFormsSource(),
  pagedStreamSource: pagedStreamSource(),
  pagedFilteredSource: pagedFilteredSource(),
  pagedJpegSource: pagedJpegSource(),
  pagedContentSource: pagedContentSource(),
  refusedReadSource: refusedReadSource(),
  spareStreamSource: spareStreamSource(),
  pagedParseSource: pagedParseSource(),
  pagedLongParseSource: pagedLongParseSource(),
  pagedContentStringSource: pagedContentStringSource(),
  indirectVersionSource: indirectVersionSource(),
  optionalContentSource: optionalContentSource(),
  optionalContentPagesSource: optionalContentPagesSource(),
  pageProfileSource: pageProfileSource(),
  sharedColorSpaceSource: sharedColorSpaceSource(),
  selfPlacementVersionSource: selfPlacementVersionSource(),
  selfPlacementPdfDocSource: selfPlacementVersionSource('(A)'),
  mergeAllSource: mergeAllSource(),
  selectionSingleSource: selectionSource(['/OC /A BDC 0 0 1 rg 0 0 10 10 re f EMC /OC /B BDC 1 0 0 rg 20 0 10 10 re f EMC 0.5 g 40 0 10 10 re f']),
  selectionStreamsSource: selectionSource(['/OC /A BDC 0 0 1 rg 0 0 10 10 re f', 'EMC /OC /B BDC 1 0 0 rg 20 0 10 10 re f EMC', '0.5 g 40 0 10 10 re f']),
  selectionFormSource: selectionSource(['/Fm Do /OC /B BDC /Fm Do EMC q 1 0 0 1 20 0 cm /Fm Do Q']),
  selectionMembershipSource: selectionMembershipSource(),
  selectionFontChainSource: fontChainSource(84),
  selectionDeepFontChainSource: fontChainSource(84, 'deepest'),
  selectionSharedStateSource: selectionSharedStateSource(),
  selectionSharedCategoriesSource: selectionSharedCategoriesSource(),
  selectionAlternatesSource: selectionAlternatesSource(),
  sharedPlacementSource: sharedPlacementSource(),
  sharedApplicationsSource: sharedApplicationsSource(),
  clipGroupsSource: clipGroupsSource(),
  lostTextClipSource: lostTextClipSource(),
  imageDefaultsSource: imageDefaultsSource(),
  paintGroupsSource: paintGroupsSource(),
  overprintSource: overprintSource(),
  shadingOverprintSource: shadingOverprintSource(),
  nonFiniteOutlineSource: nonFiniteOutlinePage(),
  postNamedGlyphSource: postNamedGlyphPage(),
};

// `bytes`, `pagedStreamSource` unless given, as a RandomAccessSource read in pages of 4,096 bytes, whose read runs `before` with its offset first.
const pagedStream = (bytes = inputs.pagedStreamSource, before?: (offset: number) => void, options: LoadOptions = {}): LoadedDocument =>
  loadDocument(
    {
      byteLength: bytes.length,
      read: (offset, target) => {
        before?.(offset);
        target.set(bytes.subarray(offset, offset + target.length));
        return target.length;
      },
    },
    { ...options, sourcePageBytes: 4096 },
  );

// The processed bytes `call` charges a budget on `pagedStream` freshly loaded.
const chargedPaged = (call: (document: LoadedDocument) => void): number =>
  chargedOn(() => {
    const document = pagedStream();
    return {
      documents: [document],
      call: () => {
        call(document);
      },
    };
  });

it('pins the charge revision and the inputs of the pinned charges', async () => {
  expect(CHARGE_REVISION, 'Set expected.revision to CHARGE_REVISION and record the charges for it.').toBe(expected.revision);
  assert.deepEqual(
    await hashBytes(inputs),
    expectedInputs,
    'An input fixture changed. Record its new hash and any resulting charges at the same CHARGE_REVISION.',
  );
}, 60_000);

const paints = inputs.paintsSource;

// `recoverySource` in segments of 256 bytes, so that its objects and stream data cross segments.
const recoverySegments = Array.from({ length: Math.ceil(inputs.recoverySource.length / 256) }, (_, index) =>
  inputs.recoverySource.subarray(index * 256, (index + 1) * 256),
);
// The objects file cut inside its page's content stream and inside the dictionary and the data of stream 22, object stream 90 and its cross-reference stream, and the paints file cut inside its content stream.
const segments = segmentsAt(inputs.objectsSource, [
  ['0 0 10 10 re f', -9],
  ['/Kind/Data', 0],
  ['stream\n', 5],
  ['/Type/ObjStm', 0],
  ['stream\n', 3],
  ['/Type/XRef', 0],
  ['stream\n', 5],
]);
const paintsSegments = segmentsAt(paints, [['/S0 cs', 0]]);
// The input and options of each pinned loadDocument charge.
const loads = new Map<string, readonly [Input, LoadOptions?]>([
  ['loadDocument.paints', [paints]],
  ['loadDocument.objectStreams', [inputs.objectsSource]],
  ['loadDocument.wrongLength', [inputs.xrefLengthSource]],
  ['loadDocument.recovered', [inputs.recoverySource, recoveryOptions]],
  ['loadDocument.recoveredSegments', [recoverySegments, recoveryOptions]],
  ['loadDocument.recoveredSharedSpans', [inputs.recoverySharedSpansSource]],
  ['loadDocument.junkBeforeHeader', [inputs.junkBeforeHeaderSource]],
  ['loadDocument.startxrefBeforeTail', [inputs.startxrefBeforeTailSource]],
  ['loadDocument.blankBeforeSection', [inputs.blankBeforeSectionSource]],
  ['loadDocument.correctedAcrossBlanks', [inputs.correctedAcrossBlanksSource]],
  ['loadDocument.segments', [segments]],
  ['loadDocument.sharedHybridStream', [inputs.sharedHybridSource]],
  ['loadDocument.headersOnRead', [inputs.objectsSource, { headerValidation: 'on-read' }]],
]);
const text = inputs.textSource;
const twoEntries = (): readonly [number, number] => {
  const document = loadDocument(paints);
  const budget = createBudget([document]);
  budget.run(() => walkPaints(document, 0, () => undefined));
  const first = budget.processedBytes.spent;
  budget.run(() => extractText(document, 0));
  return [first, budget.processedBytes.spent];
};
// A budget whose entry holds an entry of a second budget with room for all of the Flate stream's decode but its last 100 bytes, which refuses it.
const refusedInside = (): number => {
  const document = loadDocument(inputs.filtersSource);
  const budget = createBudget([document]);
  const refused = budget.run(() =>
    refusedForBytes(() => createBudget([document], { maxProcessedBytes: 2196 }).run(() => document.decodeStream(pdfReference(FILTERS.flate, 0)))),
  );
  expect(refused, 'The inner budget must refuse the decode.').toBe(true);
  return budget.processedBytes.spent;
};

// A budget whose entry holds an entry of a second budget whose maxSourceReadBytes is one byte short of what decoding stream 22 of `pagedFilteredSource` asks the source for, which refuses the read of the data's last page after the filter has decoded the pages before it, and charges the first budget the encoded data and the bytes decoded.
const refusedPagedRead = (): number => {
  const asking = pagedStream(inputs.pagedFilteredSource);
  const asked = createBudget([asking]);
  asked.run(() => asking.decodeStream(pdfReference(22, 0)));
  const document = pagedStream(inputs.pagedFilteredSource);
  const budget = createBudget([document]);
  let refusal: unknown;
  budget.run(() => {
    try {
      createBudget([document], { maxSourceReadBytes: asked.sourceReadBytes.spent - 1 }).run(() => document.decodeStream(pdfReference(22, 0)));
    } catch (error: unknown) {
      refusal = error;
    }
  });
  expect(refusal, 'The inner budget must refuse the read of the last page.').toBeInstanceOf(ResourceLimitError);
  expect(refusal).toMatchObject({ reason: 'max-source-read-bytes' });
  return budget.processedBytes.spent;
};

// The processed bytes of decoding stream 22 of `pagedFilteredSource` read in pages of 4,096 bytes under a budget whose maxProcessedBytes falls 2,500 bytes short of what that decode and a decode of stream 22 of `pagedStreamSource` in memory charge, each on a freshly loaded document, when the source's read of the second page of the first stream's data makes the second decode: the first decode is refused once its output passes the room the second left, one byte past the limit, rather than at the end of its data.
const spentDuringPagedRead = (): number => {
  const stream = pdfReference(22, 0);
  const measured = loadDocument(inputs.pagedStreamSource);
  const otherBudget = createBudget([measured]);
  otherBudget.run(() => measured.decodeStream(stream));
  const other = loadDocument(inputs.pagedStreamSource);
  const alone = pagedStream(inputs.pagedFilteredSource);
  alone.read(stream, { streamData: 'omit' });
  const aloneBudget = createBudget([alone]);
  aloneBudget.run(() => alone.decodeStream(stream));
  const text = latin1Text(inputs.pagedFilteredSource);
  const secondPage = (Math.floor((text.indexOf('stream\n', text.indexOf('/ASCIIHexDecode')) + 7) / 4096) + 1) * 4096;
  let armed = false;
  const document = pagedStream(inputs.pagedFilteredSource, offset => {
    if (armed && offset === secondPage) {
      armed = false;
      other.decodeStream(stream);
    }
  });
  document.read(stream, { streamData: 'omit' });
  const budget = createBudget([document, other], { maxProcessedBytes: aloneBudget.processedBytes.spent + otherBudget.processedBytes.spent - 2500 });
  armed = true;
  const refused = refusedForBytes(() => budget.run(() => document.decodeStream(stream)));
  expect([refused, armed], 'The budget must refuse the decode after the read of the second page.').toStrictEqual([true, false]);
  return budget.processedBytes.spent;
};

// A budget whose entry holds an entry of a second budget whose maxSourceReadBytes is one byte short of what a full save with generated object streams of the edited `pagedStreamSource` asks the source for, which refuses the save's last read of the source, made as it writes a rewritten object again under a meter of its own, and charges the first budget everything the save charged before that read.
const refusedPagedPackedSave = (): number => {
  const packed = { mode: 'full', objectStreams: 'generate' } as const satisfies SaveOptions;
  const asking = edited(pagedStream());
  const asked = createBudget([asking]);
  asked.run(() => asking.save(packed));
  const document = edited(pagedStream());
  const budget = createBudget([document]);
  let refusal: unknown;
  budget.run(() => {
    try {
      createBudget([document], { maxSourceReadBytes: asked.sourceReadBytes.spent - 1 }).run(() => document.save(packed));
    } catch (error: unknown) {
      refusal = error;
    }
  });
  expect(refusal, "The inner budget must refuse the save's last read of the source.").toBeInstanceOf(ResourceLimitError);
  expect(refusal).toMatchObject({ reason: 'max-source-read-bytes' });
  return budget.processedBytes.spent;
};

// An update of `targetSource` that writes the ID it is given, so that its save reads nothing of a source for one.
const D_UPDATE = { mode: 'incremental', fileIdentifier: [latin1Bytes('first'), latin1Bytes('second')] } satisfies SaveOptions;

// `targetSource` with the first page of `pagedJpegSource`, read in pages of 4,096 bytes under `maxSourceReadBytes`, placed with `streamData` and drawn over its page, and the update that saves it; `reads` collects the length of each read of the source.
const placedPaged = (streamData: 'view' | 'copy', maxSourceReadBytes = Number.POSITIVE_INFINITY, reads: Array<number> = []) => {
  const bytes = inputs.pagedJpegSource;
  const from = loadDocument(
    {
      byteLength: bytes.length,
      read: (offset, target) => {
        reads.push(target.length);
        target.set(bytes.subarray(offset, offset + target.length));
        return target.length;
      },
    },
    { sourcePageBytes: 4096, maxSourceReadBytes },
  );
  const into = loadDocument(inputs.targetSource);
  return {
    from,
    into,
    place: () => {
      const form = placePage(into, from, 0, { streamData });
      into.page(0).appendContent(content => {
        content.form(form, [1, 0, 0, 1, 0, 0]);
      });
      return into.save(D_UPDATE);
    },
  };
};

// The processed bytes of placing the first page of `pagedJpegSource` with `streamData` into `targetSource`, drawing it, saving the target and reading the save, charged to a budget that lists both.
const placedPagedCharge = (streamData: 'view' | 'copy'): number =>
  chargedOn(() => {
    const { from, into, place } = placedPaged(streamData);
    return {
      documents: [from, into],
      call: () => {
        place().toBytes();
      },
    };
  });

// The processed bytes a budget on `targetSource` is charged for rendering its page over which the first page of `pagedJpegSource` was drawn, the JPEG copied by view, when the source's maxSourceReadBytes is one byte short of what that render asks the source for, which refuses the read of the JPEG's last page as the rows read its scan again, after the rows before it are charged.
const refusedPagedView = (): number => {
  const reads: Array<number> = [];
  const sum = (): number => reads.reduce((total, length) => total + length, 0);
  const measured = placedPaged('view', Number.POSITIVE_INFINITY, reads);
  measured.place();
  reads.length = 0;
  renderPage(measured.into, 0, { size: PPI_72 });
  const asked = sum();
  reads.length = 0;
  const { into, place } = placedPaged('view', asked - 1, reads);
  place();
  expect(sum(), 'The load and the placement must read less than the render.').toBeLessThan(asked - 1);
  const budget = createBudget([into]);
  let refusal: unknown;
  budget.run(() => {
    try {
      renderPage(into, 0, { size: PPI_72 });
    } catch (error: unknown) {
      refusal = error;
    }
  });
  expect(refusal, "The source's allowance must refuse the render.").toBeInstanceOf(ResourceLimitError);
  expect(refusal).toMatchObject({ reason: 'max-source-read-bytes' });
  return budget.processedBytes.spent;
};

// A budget whose entry holds an entry of a second budget whose maxSourceReadBytes is one byte short of what rendering `pagedJpegSource` read in pages of 4,096 bytes asks the source for, which refuses the read of the JPEG's last page as the rows read its scan again, after the rows before it are charged.
const refusedPagedJpegRead = (): number => {
  const asking = pagedStream(inputs.pagedJpegSource);
  const asked = createBudget([asking]);
  asked.run(() => renderPage(asking, 0, { size: PPI_72 }));
  const document = pagedStream(inputs.pagedJpegSource);
  const budget = createBudget([document]);
  let refusal: unknown;
  budget.run(() => {
    try {
      createBudget([document], { maxSourceReadBytes: asked.sourceReadBytes.spent - 1 }).run(() => renderPage(document, 0, { size: PPI_72 }));
    } catch (error: unknown) {
      refusal = error;
    }
  });
  expect(refusal, "The inner budget must refuse the read of the JPEG's last page.").toBeInstanceOf(ResourceLimitError);
  expect(refusal).toMatchObject({ reason: 'max-source-read-bytes' });
  return budget.processedBytes.spent;
};

// The processed bytes of rendering `pagedJpegSource` read in pages of 4,096 bytes when the source's read of the JPEG's third page, as the rows read its scan again, makes a decode of stream 22 of `pagedStreamSource` in memory under the same budget, whose maxProcessedBytes leaves room for all of that decode and for one byte less than what the render charges up to the next MCU row: the JPEG, decoded at an eighth of its size, charges 64 bytes for each MCU row of one row, and the render is refused at that charge, one byte past the limit.
const spentDuringPagedJpegRead = (): number => {
  const text = latin1Text(inputs.pagedJpegSource);
  const thirdPage = (Math.floor((text.indexOf('stream\n', text.indexOf('/DCTDecode')) + 7) / 4096) + 2) * 4096;
  // The source of `pagedJpegSource` whose second read of the JPEG's third page after `arm` runs `atRead`.
  const armedAt = (atRead: () => void) => {
    let reads = 0;
    let armed = false;
    const document = pagedStream(inputs.pagedJpegSource, offset => {
      if (armed && offset === thirdPage) {
        reads++;
        if (reads === 2) {
          atRead();
        }
      }
    });
    document.read(pdfReference(10, 0), { streamData: 'omit' });
    return {
      document,
      arm: () => {
        armed = true;
      },
      reads: () => reads,
    };
  };
  const measured = loadDocument(inputs.pagedStreamSource);
  const otherBudget = createBudget([measured]);
  otherBudget.run(() => measured.decodeStream(pdfReference(22, 0)));
  let spentAtRead = 0;
  const alone = armedAt(() => {
    spentAtRead = aloneBudget.processedBytes.spent;
  });
  const aloneBudget = createBudget([alone.document]);
  alone.arm();
  aloneBudget.run(() => renderPage(alone.document, 0, { size: PPI_72 }));
  const other = loadDocument(inputs.pagedStreamSource);
  // After the read, the reduction takes the row it decodes, 16 bytes, and the next row is charged 8 before its MCU row charges 64.
  const limit = spentAtRead + otherBudget.processedBytes.spent + 16 + 8 + 64 - 1;
  const shared = armedAt(() => other.decodeStream(pdfReference(22, 0)));
  const budget = createBudget([shared.document, other], { maxProcessedBytes: limit });
  shared.arm();
  const refused = refusedForBytes(() => budget.run(() => renderPage(shared.document, 0, { size: PPI_72 })));
  expect(
    [refused, shared.reads(), budget.processedBytes.spent],
    'The budget must refuse the render one byte past its limit after the second read of the third page.',
  ).toStrictEqual([true, 2, limit + 1]);
  return budget.processedBytes.spent;
};

// A budget whose entry holds an entry of a second budget whose maxSourceReadBytes is one byte short of what rendering `pagedContentSource` read in pages of 4,096 bytes asks the source for, which refuses the read of the content's last page as the lexer reaches it, after the fills before it are charged.
const refusedPagedContentRead = (): number => {
  const asking = pagedStream(inputs.pagedContentSource);
  const asked = createBudget([asking]);
  asked.run(() => renderPage(asking, 0, { size: PPI_72 }));
  const document = pagedStream(inputs.pagedContentSource);
  const budget = createBudget([document]);
  let refusal: unknown;
  budget.run(() => {
    try {
      createBudget([document], { maxSourceReadBytes: asked.sourceReadBytes.spent - 1 }).run(() => renderPage(document, 0, { size: PPI_72 }));
    } catch (error: unknown) {
      refusal = error;
    }
  });
  expect(refusal, "The inner budget must refuse the read of the content's last page.").toBeInstanceOf(ResourceLimitError);
  expect(refusal).toMatchObject({ reason: 'max-source-read-bytes' });
  return budget.processedBytes.spent;
};

// The processed bytes of rendering `refusedReadSource`, read in pages of 4,096 bytes, again after the source's read of the image data's second page threw in the first render, which had parsed and kept the content stream whose short Length it reported: the refused render drops that warning and what it kept of the stream, so the render made again parses the stream again.
const renderAfterRefusedRead = (): number => {
  const text = latin1Text(inputs.refusedReadSource);
  const secondPage = (Math.floor((text.indexOf('stream\n', text.indexOf('10 0 obj')) + 7) / 4096) + 1) * 4096;
  return chargedOn(() => {
    const thrown = new Error('the read failed');
    let failing = false;
    const document = pagedStream(inputs.refusedReadSource, offset => {
      if (failing && offset === secondPage) {
        failing = false;
        throw thrown;
      }
    });
    failing = true;
    let refusal: unknown;
    try {
      renderPage(document, 0, { size: PPI_72 });
    } catch (error: unknown) {
      refusal = error;
    }
    expect(refusal, "The source's read of the data's second page must refuse the render.").toBeInstanceOf(ResourceLimitError);
    expect(refusal).toMatchObject({ reason: 'source-read-failed', cause: thrown });
    expect(document.warnings).toStrictEqual([]);
    return {
      documents: [document],
      call: () => {
        renderPage(document, 0, { size: PPI_72 });
      },
    };
  });
};

// The processed bytes of rendering `spareStreamSource`, read in pages of 4,096 bytes at a maxPinnedObjectStreamBytes of 0 and a parsedObjectCacheBytes of 2,000, again after the source's read of the image data's second page threw in a second render: the first render decoded object stream 90 into the spare pool, the image pushed its member out of the cache, and the refused render read the stream from the spare pool without decoding it, so it keeps the stream and the render made again does not decode it.
const renderAfterRefusedSpareRead = (): number => {
  const text = latin1Text(inputs.spareStreamSource);
  const secondPage = (Math.floor((text.indexOf('stream\n', text.indexOf('10 0 obj')) + 7) / 4096) + 1) * 4096;
  return chargedOn(() => {
    const thrown = new Error('the read failed');
    let failing = false;
    const document = pagedStream(
      inputs.spareStreamSource,
      offset => {
        if (failing && offset === secondPage) {
          failing = false;
          throw thrown;
        }
      },
      { maxPinnedObjectStreamBytes: 0, parsedObjectCacheBytes: 2000 },
    );
    renderPage(document, 0, { size: PPI_72 });
    failing = true;
    let refusal: unknown;
    try {
      renderPage(document, 0, { size: PPI_72 });
    } catch (error: unknown) {
      refusal = error;
    }
    expect(refusal, "The source's read of the data's second page must refuse the render.").toBeInstanceOf(ResourceLimitError);
    expect(refusal).toMatchObject({ reason: 'source-read-failed', cause: thrown });
    return {
      documents: [document],
      call: () => {
        renderPage(document, 0, { size: PPI_72 });
      },
    };
  });
};

// The processed bytes of rendering `spareStreamSource`, read in pages of 4,096 bytes at a sourceCacheBytes of 8,192, a maxPinnedObjectStreamBytes of 0 and a parsedObjectCacheBytes of 2,000, again after the source's read of the page holding object stream 90 threw in a second render: the first render decoded the stream into the spare pool and the image pushed that page out of the page cache, so the refused render's parse of the stream object, which reading the stream from the spare pool makes again, fails before it reaches the image, the stream stays in the pool and the render made again does not decode it.
const renderAfterRefusedSpareDecodeRead = (): number => {
  const streamPage = Math.floor(latin1Text(inputs.spareStreamSource).indexOf('90 0 obj') / 4096) * 4096;
  return chargedOn(() => {
    const thrown = new Error('the read failed');
    let failing = false;
    const document = pagedStream(
      inputs.spareStreamSource,
      offset => {
        if (failing && offset === streamPage) {
          failing = false;
          throw thrown;
        }
      },
      { sourceCacheBytes: 8192, maxPinnedObjectStreamBytes: 0, parsedObjectCacheBytes: 2000 },
    );
    renderPage(document, 0, { size: PPI_72 });
    failing = true;
    let refusal: unknown;
    try {
      renderPage(document, 0, { size: PPI_72 });
    } catch (error: unknown) {
      refusal = error;
    }
    expect(refusal, "The source's read of the object stream's page must refuse the render.").toBeInstanceOf(ResourceLimitError);
    expect(refusal).toMatchObject({ reason: 'source-read-failed', cause: thrown });
    return {
      documents: [document],
      call: () => {
        renderPage(document, 0, { size: PPI_72 });
      },
    };
  });
};

// The processed bytes of rendering `pagedContentSource` read in pages of 4,096 bytes when the source's read of the content's second page, as the lexer reaches it, makes a decode of stream 22 of `pagedStreamSource` in memory under the same budget, whose maxProcessedBytes leaves room for all of that decode, for what the render charged before the read and for one byte less than the render's first charge after it: the render is refused at that charge, one byte past the limit.
const spentDuringPagedContentRead = (): number => {
  const text = latin1Text(inputs.pagedContentSource);
  const secondPage = (Math.floor((text.indexOf('stream\n', text.indexOf('4 0 obj')) + 7) / 4096) + 1) * 4096;
  // The source of `pagedContentSource` whose read of the content's second page runs `atRead`.
  const readingAt = (atRead: () => void) => {
    let reads = 0;
    let armed = false;
    const document = pagedStream(inputs.pagedContentSource, offset => {
      if (armed && offset === secondPage) {
        reads++;
        atRead();
      }
    });
    document.read(pdfReference(4, 0), { streamData: 'omit' });
    armed = true;
    return { document, reads: () => reads };
  };
  const measured = loadDocument(inputs.pagedStreamSource);
  const otherBudget = createBudget([measured]);
  otherBudget.run(() => measured.decodeStream(pdfReference(22, 0)));
  // What the render alone charged before the read, and then, under a limit of that, at its first charge after the read, which it refuses.
  let spentAtRead = 0;
  const alone = readingAt(() => {
    spentAtRead = aloneBudget.processedBytes.spent;
  });
  const aloneBudget = createBudget([alone.document]);
  aloneBudget.run(() => renderPage(alone.document, 0, { size: PPI_72 }));
  const atLimit = readingAt(() => undefined);
  const atLimitBudget = createBudget([atLimit.document], { maxProcessedBytes: spentAtRead });
  expect(
    [alone.reads(), refusedForBytes(() => atLimitBudget.run(() => renderPage(atLimit.document, 0, { size: PPI_72 }))), atLimit.reads()],
    'The render must read the second page once, and charge after it.',
  ).toStrictEqual([1, true, 1]);
  const firstCharge = atLimitBudget.processedBytes.spent - spentAtRead;
  const other = loadDocument(inputs.pagedStreamSource);
  const limit = spentAtRead + otherBudget.processedBytes.spent + firstCharge - 1;
  const shared = readingAt(() => other.decodeStream(pdfReference(22, 0)));
  const budget = createBudget([shared.document, other], { maxProcessedBytes: limit });
  const refused = refusedForBytes(() => budget.run(() => renderPage(shared.document, 0, { size: PPI_72 })));
  expect(
    [refused, shared.reads(), budget.processedBytes.spent],
    'The budget must refuse the render one byte past its limit after the read of the second page.',
  ).toStrictEqual([true, 1, limit + 1]);
  return budget.processedBytes.spent;
};

// The processed bytes of reading object 22 of `pagedParseSource` read in pages of 4,096 bytes, whose parse runs out of the first page and goes on over the pages, charged as the same file in one array charges it.
const pagedParse = (): number => {
  const spent = chargedOn(() => {
    const document = pagedStream(inputs.pagedParseSource);
    return { documents: [document], call: () => document.get(pdfReference(22, 0)) };
  });
  expect(spent, 'A parse across pages must be charged as in one array.').toBe(charged(inputs.pagedParseSource, document => document.get(pdfReference(22, 0))));
  return spent;
};

// The processed bytes of reading object 22 of `pagedParseSource` read in pages of 4,096 bytes when the source's first read of the second page, which the parse over the pages reaches, makes a decode of stream 22 of `pagedStreamSource` in memory under the same budget, whose maxProcessedBytes leaves room for all of that decode and for one byte less than what the read charges, all of it after the source's read, since the attempt in the first page that ran out of it is not charged: the parse is refused when it charges what it read, one byte past the limit.
const spentDuringPagedParse = (): number => {
  const object = pdfReference(22, 0);
  // The source of `pagedParseSource` whose first read of the second page runs `atRead`; the string that crosses it is read again as it is decoded.
  const readingAt = (atRead: () => void) => {
    let reads = 0;
    const document = pagedStream(inputs.pagedParseSource, offset => {
      if (offset === 4096) {
        reads++;
        if (reads === 1) {
          atRead();
        }
      }
    });
    return { document, reads: () => reads };
  };
  const measured = loadDocument(inputs.pagedStreamSource);
  const otherBudget = createBudget([measured]);
  otherBudget.run(() => measured.decodeStream(pdfReference(22, 0)));
  // What the read alone charged before the source's read, and in all.
  let spentAtRead = 0;
  const alone = readingAt(() => {
    spentAtRead = aloneBudget.processedBytes.spent;
  });
  const aloneBudget = createBudget([alone.document]);
  aloneBudget.run(() => alone.document.get(object));
  const other = loadDocument(inputs.pagedStreamSource);
  const limit = otherBudget.processedBytes.spent + aloneBudget.processedBytes.spent - 1;
  const shared = readingAt(() => other.decodeStream(pdfReference(22, 0)));
  const budget = createBudget([shared.document, other], { maxProcessedBytes: limit });
  const refused = refusedForBytes(() => budget.run(() => shared.document.get(object)));
  expect(
    [alone.reads(), spentAtRead, refused, shared.reads(), budget.processedBytes.spent],
    'The attempt in the first page must charge nothing, and the budget must refuse the read one byte past its limit when the parse ends after the read of the second page.',
  ).toStrictEqual([2, 0, true, 2, limit + 1]);
  return budget.processedBytes.spent;
};

// The processed bytes of reading object 22 of `pagedLongParseSource` read in pages of 4,096 bytes under the default cache of 16 MiB, larger than the file, charged as the same file in one array charges it: its string of 30,000 bytes runs over seven pages, more than the two the lexer keeps, and each byte of it is charged once however often its pages are read.
const pagedLongParse = (): number => {
  const spent = chargedOn(() => {
    const document = pagedStream(inputs.pagedLongParseSource);
    return { documents: [document], call: () => document.get(pdfReference(22, 0)) };
  });
  expect(spent, 'A parse across pages must be charged as in one array.').toBe(
    charged(inputs.pagedLongParseSource, document => document.get(pdfReference(22, 0))),
  );
  return spent;
};

// The bytes that reading object 22 of `pagedLongParseSource` as in `pagedLongParse` asks the source for: each page of its string that the cache does not keep is read as the string is counted and again as it is decoded.
const pagedLongParseSourceReads = (): number => {
  const document = pagedStream(inputs.pagedLongParseSource);
  const budget = createBudget([document]);
  budget.run(() => document.get(pdfReference(22, 0)));
  return budget.sourceReadBytes.spent;
};

// The processed bytes of reading object 22 of `pagedLongParseSource` as in `pagedLongParse` under a maxSourceReadBytes three pages short of what that call asks of the source, which covers the six pages the count pass reads and the first three that the decode pass reads again from the string's start: the decode pass is refused with max-source-read-bytes at its fourth, and the string counts as scanned to its end.
const refusedPagedStringDecode = (): number => {
  const offsets: Array<number> = [];
  const document = pagedStream(inputs.pagedLongParseSource, offset => {
    offsets.push(offset);
  });
  offsets.length = 0;
  const budget = createBudget([document], { maxSourceReadBytes: pagedLongParseSourceReads() - 3 * 4096 });
  let reason = '';
  try {
    budget.run(() => document.get(pdfReference(22, 0)));
  } catch (error: unknown) {
    if (!(error instanceof ResourceLimitError)) {
      throw error;
    }
    reason = error.reason;
  }
  expect([reason, offsets], "The decode pass must be refused after it goes back to the string's start.").toStrictEqual([
    'max-source-read-bytes',
    [4096, 8192, 12_288, 16_384, 20_480, 24_576, 4096, 8192, 12_288],
  ]);
  return budget.processedBytes.spent;
};

// The bytes that `extractText` of `pagedContentStringSource` read in pages of 4,096 bytes asks of the source, from `createBudget(...).sourceReadBytes`: the lexer reads content data past the cache, so each page of the string is read as the string is counted and again as it is decoded.
const pagedContentStringReads = (): number => {
  const offsets: Array<number> = [];
  const document = pagedStream(inputs.pagedContentStringSource, offset => {
    offsets.push(offset);
  });
  offsets.length = 0;
  const budget = createBudget([document]);
  budget.run(() => extractText(document, 0));
  const pages = [236, 4096, 8192, 12_288, 16_384];
  expect(offsets, 'Each page of the string must be read twice.').toStrictEqual([...pages, ...pages]);
  return budget.sourceReadBytes.spent;
};

// The processed bytes of reading object 22 of `pagedLongParseSource` read in pages of 4,096 bytes when the source's read of the second page makes a decode of stream 22 of `pagedStreamSource` in memory under the same budget, whose maxProcessedBytes leaves room for all of that decode and for one byte less than the bytes from the object's start to the second page, which the parse charges once it ends: the parse is refused once that read returns, one byte past the limit, reading no later page, where with room for those bytes it reads the third page too and is refused once that read returns.
const spentWhenPagedReadExhausts = (): number => {
  const object = pdfReference(22, 0);
  const before = 4096 - latin1Text(inputs.pagedLongParseSource).indexOf('22 0 obj');
  const measured = loadDocument(inputs.pagedStreamSource);
  const otherBudget = createBudget([measured]);
  otherBudget.run(() => measured.decodeStream(pdfReference(22, 0)));
  // Whether reading object 22 is refused, the offsets of the reads it makes, and what it charges, under a budget that leaves `room` once the source's read of the second page has decoded the other stream.
  const readUnder = (room: number) => {
    const other = loadDocument(inputs.pagedStreamSource);
    const offsets: Array<number> = [];
    let reading = false;
    const document = pagedStream(inputs.pagedLongParseSource, offset => {
      if (reading) {
        offsets.push(offset);
      }
      if (reading && offset === 4096) {
        other.decodeStream(pdfReference(22, 0));
      }
    });
    const budget = createBudget([document, other], { maxProcessedBytes: otherBudget.processedBytes.spent + room });
    reading = true;
    const refused = refusedForBytes(() => budget.run(() => document.get(object)));
    return { refused, offsets, spent: budget.processedBytes.spent };
  };
  const tight = readUnder(before - 1);
  const room = otherBudget.processedBytes.spent + before;
  expect(
    [tight, readUnder(before)],
    'The parse must be refused one byte past the limit once a read leaves less room than the bytes before the page it read, and read no later page.',
  ).toStrictEqual([
    { refused: true, offsets: [4096], spent: room },
    { refused: true, offsets: [4096, 8192], spent: room + 1 },
  ]);
  return tight.spent;
};

// The structure bytes of placing the first page of `input` into a new document, measured in the budgeted call that `charged` makes.
const placedStructureBytes = (input: Input, options: PlacePageOptions = {}): number => {
  let structureBytes = 0;
  charged(input, document => {
    structureBytes = placePage(createDocument(), document, 0, options).placement.structureBytes;
  });
  return structureBytes;
};

// The most bytes the first call of a glyph outline reader on trueTypeTextSource holds for the codes of A, B and A, with no parsed object kept.
const HELD_GLYPH_OUTLINE_READER = 9872;

// The processed bytes `call` charges for `input`, loaded with no parsed object kept, before ResourceLimitError `max-held-bytes` ends it; read without a processed-bytes bound, since under one of exactly the charge a decoder's output can reach that bound at the byte whose growth the held bound refuses, and the processed bytes refuse it first.
const heldRefusalCharge = (input: Input, call: (document: LoadedDocument) => void, message: string): number => {
  const document = loadDocument(input, { parsedObjectCacheBytes: 0 });
  const budget = createBudget([document]);
  let refusal: unknown;
  try {
    budget.run(() => {
      call(document);
    });
  } catch (error: unknown) {
    refusal = error;
  }
  assert.deepEqual(
    [refusal instanceof ResourceLimitError, refusal instanceof ResourceLimitError ? refusal.reason : undefined],
    [true, 'max-held-bytes'],
    message,
  );
  return budget.processedBytes.spent;
};

// The measurement of each pinned charge by its name, each made in a test of its own.
const chargeMeasurements = () => {
  const charges = {
    ...Object.fromEntries([...loads].map(([key, [input, options]]) => [key, () => loadCharge(input, options)])),
    'get.stream': () => charged(inputs.objectsSource, document => document.get(pdfReference(22, 0))),
    'get.streamHeaderOnRead': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.objectsSource, { headerValidation: 'on-read' });
        return {
          documents: [document],
          call: () => {
            document.get(pdfReference(22, 0));
          },
        };
      }),
    'get.compressed': () => charged(inputs.objectsSource, document => document.get(pdfReference(20, 0))),
    'get.refusedObjectBytes': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.longStringSource, { maxObjectBytes: 1000 });
        return {
          documents: [document],
          call: () => {
            try {
              document.get(pdfReference(3, 0));
            } catch (error: unknown) {
              if (error instanceof ResourceLimitError && error.reason === 'max-object-bytes') {
                return;
              }
              throw error;
            }
            throw new Error('the string must pass maxObjectBytes');
          },
        };
      }),
    'get.refusedInString': () => {
      const document = loadDocument(inputs.pollStringSource);
      const budget = createBudget([document], { maxProcessedBytes: 32_768 });
      expect(
        refusedForBytes(() => budget.run(() => document.get(pdfReference(3, 0)))),
        'The string must pass maxProcessedBytes.',
      ).toBe(true);
      return budget.processedBytes.spent;
    },
    'get.afterHeldLoad': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.heldLoadSource, { maxHeldBytes: 1500, parsedObjectCacheBytes: 0 });
        return {
          documents: [document],
          call: () => {
            document.get(pdfReference(3, 0));
          },
        };
      }),
    'read.stream': () => charged(inputs.objectsSource, document => document.read(pdfReference(22, 0))),
    'get.segments': () => charged(segments, document => document.get(pdfReference(22, 0))),
    'get.compressedSegments': () => charged(segments, document => document.get(pdfReference(20, 0))),
    'get.compressedPastPinnedBound': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.twoObjectStreamsSource, { parsedObjectCacheBytes: 0, maxPinnedObjectStreamBytes: 0 });
        return {
          documents: [document],
          call: () => {
            for (const number of [20, 21, 20]) {
              document.get(pdfReference(number, 0));
            }
          },
        };
      }),
    // Object stream 90 costs 518 bytes and stream 91 costs 525, so the bound pins stream 90 alone, and reading stream 91 leaves it pinned.
    'get.compressedOverPinnedBound': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.twoObjectStreamsSource, { parsedObjectCacheBytes: 0, maxPinnedObjectStreamBytes: 518 });
        return {
          documents: [document],
          call: () => {
            for (const number of [20, 21, 20]) {
              document.get(pdfReference(number, 0));
            }
          },
        };
      }),
    'get.compressedHeldPastPinnedBound': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.twoObjectStreamsSource, { parsedObjectCacheBytes: 0, maxPinnedObjectStreamBytes: 0 });
        return {
          documents: [document],
          call: () => {
            for (const number of [20, 1, 20]) {
              document.get(pdfReference(number, 0));
            }
          },
        };
      }),
    // The first read, an operation of its own, decodes object stream 90 and keeps it for that operation only, so the measured read of its member decodes it again.
    'get.compressedAfterHeldOperation': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.twoObjectStreamsSource, { parsedObjectCacheBytes: 0, maxPinnedObjectStreamBytes: 0 });
        document.get(pdfReference(20, 0));
        return {
          documents: [document],
          call: () => {
            for (const number of [1, 20]) {
              document.get(pdfReference(number, 0));
            }
          },
        };
      }),
    // The first read, an operation of its own, parses object 20 and holds it for that operation only, since it alone costs more than the empty cache; the measured read parses it again from the pinned stream 90.
    'get.afterHeldObjectOperation': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.twoObjectStreamsSource, { parsedObjectCacheBytes: 0 });
        document.get(pdfReference(20, 0));
        return { documents: [document], call: () => document.get(pdfReference(20, 0)) };
      }),
    // The first read decodes object stream 90 into the spare pool, and the second, of the stream's other member, takes it from there, which reads the item of its Filter array again without decoding.
    'get.compressedFromSpare': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.arrayFilterObjectStreamSource, { maxPinnedObjectStreamBytes: 0 });
        document.get(pdfReference(20, 0));
        return { documents: [document], call: () => document.get(pdfReference(21, 0)) };
      }),
    'read.pagedStream': () => chargedPaged(document => document.read(pdfReference(22, 0))),
    'read.pagedStreamDictionary': () => chargedPaged(document => document.read(pdfReference(22, 0), { streamData: 'omit' })),
    'encodedStream.unknownFilter': () => charged(inputs.unknownFilterSource, document => document.encodedStream(pdfReference(10, 0))),
    'encodedStream.sharedParameters': () => charged(inputs.sharedParametersSource, document => document.encodedStream(pdfReference(10, 0))),
    'encodedStream.parameterString': () => charged(inputs.parameterStringSource, document => document.encodedStream(pdfReference(10, 0))),
    'encodedStream.pagedStream': () => chargedPaged(document => document.encodedStream(pdfReference(22, 0))),
    'decodeStream.pagedReadRefused': refusedPagedRead,
    'decodeStream.pagedReadSpent': spentDuringPagedRead,
    'renderPage.pagedJpegReadRefused': refusedPagedJpegRead,
    'renderPage.pagedJpegReadSpent': spentDuringPagedJpegRead,
    'renderPage.pagedContentReadRefused': refusedPagedContentRead,
    'renderPage.pagedContentReadSpent': spentDuringPagedContentRead,
    'renderPage.afterRefusedRead': renderAfterRefusedRead,
    'renderPage.afterRefusedSpareRead': renderAfterRefusedSpareRead,
    'renderPage.afterRefusedSpareDecodeRead': renderAfterRefusedSpareDecodeRead,
    'get.pagedParse': pagedParse,
    'get.pagedParseReadSpent': spentDuringPagedParse,
    'get.pagedParseReadExhausted': spentWhenPagedReadExhausts,
    'get.pagedLongParse': pagedLongParse,
    'get.pagedLongParseSourceReadBytes': pagedLongParseSourceReads,
    'get.pagedStringDecodeRefused': refusedPagedStringDecode,
    'extractText.pagedStringSourceReadBytes': pagedContentStringReads,
    'set.segments': () =>
      charged(inputs.objectsSource, document => {
        document.set(pdfReference(22, 0), {
          kind: 'stream',
          dictionary: new PdfDictionaryEntries(),
          data: { byteLength: 7, spans: [latin1Bytes('0 g '), latin1Bytes('0 G')] },
        });
      }),
    'set.resizable': () =>
      charged(inputs.objectsSource, document => {
        // An array in a resizable buffer is copied into one of fixed length when the stream is set, since the caller can shrink it.
        const data = new Uint8Array(new ArrayBuffer(1000, { maxByteLength: 2000 }));
        data.fill(0x20);
        document.set(pdfReference(22, 0), { kind: 'stream', dictionary: new PdfDictionaryEntries(), data });
      }),
    ...Object.fromEntries(
      Object.entries(FILTERS).map(([name, number]) => [
        `decodeStream.${name}`,
        () => charged(inputs.filtersSource, document => document.decodeStream(pdfReference(number, 0))),
      ]),
    ),
    'contentStreams.unfiltered': () => charged(inputs.filtersSource, document => document.page(0).contentStreams()),
    'decodeStream.refusedPredictor': () =>
      charged(inputs.refusedPredictorSource, document => {
        try {
          document.decodeStream(pdfReference(10, 0));
        } catch (error: unknown) {
          if (error instanceof ParseError && error.reason === 'stream-filter') {
            return;
          }
          throw error;
        }
        throw new Error('the predictor parameters must be refused');
      }),
    'decodeStream.wrongLength': () => charged(inputs.wrongLengthSource, document => document.decodeStream(pdfReference(4, 0))),
    'decodeStream.blankRun': () => charged(inputs.blankRunSource, document => document.decodeStream(pdfReference(4, 0))),
    'decodeStream.keywordBlanks': () => charged(inputs.keywordBlanksSource, document => document.decodeStream(pdfReference(4, 0))),
    'decodeStream.missingEndobj': () => charged(inputs.missingEndobjSource, document => document.decodeStream(pdfReference(4, 0))),
    'decodeStream.afterLastEndstream': () => charged(inputs.afterLastEndstreamSource, document => document.decodeStream(pdfReference(4, 0))),
    'decodeStream.paddedLength': () => charged(inputs.paddedLengthSource, document => document.decodeStream(pdfReference(4, 0))),
    'decodeStream.segments': () => charged(segments, document => document.decodeStream(pdfReference(22, 0))),
    'decodeStream.converted': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.imageSource);
        convertToCmyk(document, conversionOptions);
        return {
          documents: [document],
          call: () => {
            document.decodeStream(pdfReference(10, 0));
          },
        };
      }),
    'imageRows.flatePngCall': () =>
      charged(inputs.imageRowsSource, document => {
        document.imageRows(pdfReference(10, 0));
      }),
    'imageRows.flatePng': () => {
      // Each read of rows runs under budgets of the document's limits, so it is measured as the smallest maxProcessedBytes the read runs under, which only it decides.
      const charge = smallestLimit(maxProcessedBytes => {
        const document = loadDocument(inputs.imageRowsSource, { maxProcessedBytes });
        for (const row of document.imageRows(pdfReference(10, 0))) {
          expect(row.length).toBe(384);
        }
      });
      expect(loadCharge(inputs.imageRowsSource), 'Loading must cost less than reading the rows.').toBeLessThan(charge);
      return charge;
    },
    'imageRows.flatePngInBudget': () =>
      charged(inputs.imageRowsSource, document => {
        for (const row of document.imageRows(pdfReference(10, 0))) {
          expect(row.length).toBe(384);
        }
      }),
    ...Object.fromEntries(
      Object.entries({ unfiltered: 10, identityCrypt: 11 }).map(([name, number]) => [
        `imageRows.${name}`,
        () => {
          const charge = smallestLimit(maxProcessedBytes => {
            const document = loadDocument(inputs.unfilteredImageRowsSource, { maxProcessedBytes });
            for (const row of document.imageRows(pdfReference(number, 0))) {
              expect(row.length).toBe(128);
            }
          });
          expect(loadCharge(inputs.unfilteredImageRowsSource), 'Loading must cost less than reading the rows.').toBeLessThan(charge);
          return charge;
        },
      ]),
    ),
    'imageRows.longPredictorRow': () =>
      charged(inputs.predictorRowShapesSource, document => {
        const rows = Array.from(document.imageRows(pdfReference(10, 0), { predictorRows: 'any' }));
        expect(rows.map(row => row.length)).toStrictEqual([3509]);
      }),
    // The predictor's failure ends the reading of the FlateDecode output it reads from, after its first chunk.
    'imageRows.failedPredictor': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.failedPredictorImageSource);
        return {
          documents: [document],
          call: () => {
            try {
              Array.from(document.imageRows(pdfReference(10, 0)));
            } catch (error: unknown) {
              if (!(error instanceof ParseError)) {
                throw error;
              }
              return;
            }
            expect.unreachable('The predictor must refuse the first tag.');
          },
        };
      }),
    // The failure of the last filter ends the reading of the FlateDecode output after the two chunks the middle filter read for its first chunk.
    'imageRows.failedMiddleFilter': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.failedPredictorImageSource);
        return {
          documents: [document],
          call: () => {
            try {
              Array.from(document.imageRows(pdfReference(12, 0)));
            } catch (error: unknown) {
              if (!(error instanceof ParseError)) {
                throw error;
              }
              expect(error).toMatchObject({ reason: 'stream-data', offset: 0 });
              return;
            }
            expect.unreachable('The last ASCIIHexDecode filter must refuse its first byte.');
          },
        };
      }),
    // The end of the ASCIIHexDecode data ends the read at the second row, after the first chunk of FlateDecode output.
    'imageRows.endedChain': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.failedPredictorImageSource);
        return {
          documents: [document],
          call: () => {
            const rows: Array<Uint8Array> = [];
            try {
              for (const row of document.imageRows(pdfReference(13, 0))) {
                rows.push(row);
              }
            } catch (error: unknown) {
              if (!(error instanceof ParseError)) {
                throw error;
              }
              expect(error).toMatchObject({ reason: 'image-truncated', offset: 1 });
              expect(rows).toStrictEqual([Uint8Array.of(0x41)]);
              return;
            }
            expect.unreachable('The data must end before the second row.');
          },
        };
      }),
    'imageRows.trailerStep': () =>
      charged(
        inputs.trailerStepImageSource,
        document => {
          const warnings: Array<LoadWarning> = [];
          const rows = Array.from(
            document.imageRows(pdfReference(10, 0), {
              onWarning: warning => {
                warnings.push(warning);
              },
            }),
          );
          expect({ rows: rows.length, warnings }).toStrictEqual({ rows: 256, warnings: [] });
        },
        65_536,
      ),
    ...Object.fromEntries(
      Object.entries({ dct: 10, dctAfterFlate: 11 }).map(([name, number]) => [
        `imageRows.${name}`,
        () =>
          charged(inputs.dctImageRowsSource, document => {
            const rows = Array.from(document.imageRows(pdfReference(number, 0)));
            expect(rows.map(row => row.length)).toStrictEqual(Array.from({ length: 64 }, () => 64));
          }),
      ]),
    ),
    'imageRows.colorSpaceRangeCall': () =>
      charged(inputs.colorSpaceRangeImageSource, document => {
        document.imageRows(pdfReference(10, 0));
        document.imageRows(pdfReference(14, 0));
      }),
    'renderPage.failedPredictorChain': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.failedPredictorImageSource);
        return {
          documents: [document],
          call: () => {
            expect(renderPage(document, 0, { size: PPI_72 }).warnings.map(({ kind }) => kind)).toStrictEqual(['image-damaged']);
          },
        };
      }),
    'walkPaints.everyDraw': () => charged(paints, document => walkPaints(document, 0, () => undefined)),
    'walkPaints.oncePerState': () => charged(paints, document => walkPaints(document, 0, () => undefined, { forms: 'once-per-state' })),
    'walkGeometry.everyDraw': () => charged(paints, document => walkGeometry(document, 0, () => undefined)),
    // The text of trueTypeTextSource, A, B and A again, under glyphOutlines read: each glyph's outline read once, A's second use taken from the outline cache, and each of the three uses charged its points.
    'walkGeometry.glyphOutlines': () => charged(inputs.trueTypeTextSource, document => walkGeometry(document, 0, () => undefined, { glyphOutlines: 'read' })),
    // The font of trueTypeTextSource, object 10, read without a page for the codes of A, B and A: the font's model and program read, and A's 4 points and B's 3 each charged once.
    'glyphOutlineReader.first': () =>
      charged(inputs.trueTypeTextSource, document => {
        createGlyphOutlineReader(document)(pdfReference(10, 0), [65, 66, 65]);
      }),
    // The font of arrayFilterFontSource, read for A alone by a reader that keeps fewer bytes of font programs than the document allows decoded, so that the three items of the program's Filter are read once under the document's limits and once more by the decode.
    'glyphOutlineReader.narrowedDecode': () =>
      charged(inputs.arrayFilterFontSource, document => {
        const outline = createGlyphOutlineReader(document, { maxFontBytes: 1_000_000 })(pdfReference(10, 0), [65]).get(65);
        expect(outline).toMatchObject({ kind: 'outline' });
      }),
    // A second call of the same reader for B alone: the font's model read again, its program kept, and B's 3 points charged.
    'glyphOutlineReader.repeat': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.trueTypeTextSource);
        const read = createGlyphOutlineReader(document);
        read(pdfReference(10, 0), [65]);
        return {
          documents: [document],
          call: () => {
            read(pdfReference(10, 0), [66]);
          },
        };
      }),
    // The first call under a maxHeldBytes of HELD_GLYPH_OUTLINE_READER - 1, with no parsed object kept: what it charges before the call is refused.
    'glyphOutlineReader.heldRefusal': () =>
      heldRefusalCharge(
        inputs.trueTypeTextSource,
        document => {
          createGlyphOutlineReader(document, { maxHeldBytes: HELD_GLYPH_OUTLINE_READER - 1 })(pdfReference(10, 0), [65, 66, 65]);
        },
        'The call must be refused one byte below what it holds.',
      ),
    // The text clip of textClipSource, A and B in render mode 7, under glyphOutlines read: the clip node's two glyphs each charged their points once.
    'walkGeometry.glyphOutlinesClip': () => charged(inputs.textClipSource, document => walkGeometry(document, 0, () => undefined, { glyphOutlines: 'read' })),
    'walkGeometry.clipGroups': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.clipGroupsSource, { parsedObjectCacheBytes: 0 });
        return {
          documents: [document],
          call: () => {
            walkGeometry(document, 0, () => undefined);
          },
        };
      }),
    'walkGeometry.lostTextClip': () => charged(inputs.lostTextClipSource, document => walkGeometry(document, 0, () => undefined)),
    // The Default spaces are read once for the two draws, though no parsed object is kept.
    'walkGeometry.imageDefaults': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.imageDefaultsSource, { parsedObjectCacheBytes: 0 });
        return {
          documents: [document],
          call: () => {
            walkGeometry(document, 0, () => undefined);
          },
        };
      }),
    // Three fonts whose glyph A has an outline point no double holds, filled and clipping under glyphOutlines read: each glyph is unavailable, so that no use of an outline is charged its points.
    'walkGeometry.nonFiniteOutlines': () =>
      charged(inputs.nonFiniteOutlineSource, document => walkGeometry(document, 0, () => undefined, { glyphOutlines: 'read' })),
    'walkPaints.optionalContentGroups': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.paintGroupsSource, { parsedObjectCacheBytes: 0 });
        return {
          documents: [document],
          call: () => {
            walkPaints(document, 0, () => undefined);
          },
        };
      }),
    'walkPaints.overprint': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.overprintSource, { parsedObjectCacheBytes: 0 });
        return {
          documents: [document],
          call: () => {
            walkPaints(document, 0, () => undefined);
          },
        };
      }),
    'walkPaints.shadingOverprint': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.shadingOverprintSource, { parsedObjectCacheBytes: 0 });
        return {
          documents: [document],
          call: () => {
            walkPaints(document, 0, () => undefined);
          },
        };
      }),
    'walkPaints.keptFormContent': () => chargedFormWalk(inputs.keptFormContentSource),
    'walkPaints.formContentPastBound': () => chargedFormWalk(inputs.formContentPastBoundSource),
    'walkPaints.longNames': () => charged(inputs.longNamesSource, document => walkPaints(document, 0, () => undefined, { forms: 'once-per-state' })),
    'walkPaints.namesPastShared': () =>
      charged(inputs.namesPastSharedSource, document => walkPaints(document, 0, () => undefined, { forms: 'once-per-state' })),
    'walkPaints.longNamesPastBound': () =>
      charged(inputs.longNamesPastBoundSource, document => walkPaints(document, 0, () => undefined, { forms: 'once-per-state' })),
    'walkPaints.unusedLongNames': () =>
      charged(inputs.unusedLongNamesSource, document => {
        const { paints, formReuse } = walkPaints(document, 0, () => undefined, { forms: 'once-per-state' });
        expect([paints, formReuse]).toStrictEqual([1180, { skipped: 1180, pastBounds: 0 }]);
      }),
    'walkPaints.tintsRebuilt': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.tintsSource, { maxDecodedBytes: 4096 });
        return {
          documents: [document],
          call: () => {
            walkPaints(document, 0, () => undefined);
          },
        };
      }),
    'walkPaints.colorantNames': () => charged(inputs.colorantNamesSource, document => walkPaints(document, 0, () => undefined)),
    // Under a maxHeldBytes that holds one of the two object streams, the check of how objects are written decodes each stream again for each of its spaces.
    'walkPaints.heldObjectStreams': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.interleavedObjectStreamsSource, { parsedObjectCacheBytes: 0, maxPinnedObjectStreamBytes: 0 });
        return {
          documents: [document],
          call: () => {
            walkPaints(document, 0, () => undefined, { maxHeldBytes: 120_000 });
          },
        };
      }),
    // The read of how each function is written finds its object stream decoded for the first function it holds, where the document keeps neither.
    'walkPaints.tintsInObjectStreams': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.tintsInObjectStreamsSource, { parsedObjectCacheBytes: 0, maxPinnedObjectStreamBytes: 0 });
        return {
          documents: [document],
          call: () => {
            walkPaints(document, 0, () => undefined);
          },
        };
      }),
    'walkPaints.stitchingRange': () => charged(inputs.rangeSource, document => walkPaints(document, 0, () => undefined)),
    'walkPaints.deviceNColorants': () => charged(inputs.deviceNColorantsSource, document => walkPaints(document, 0, () => undefined)),
    'walkPaints.sharedFunctionArrays': () => charged(inputs.sharedFunctionArraysSource, document => walkPaints(document, 0, () => undefined)),
    'walkPaints.manyTints': () => charged(inputs.manyTintsSource, document => walkPaints(document, 0, () => undefined)),
    'walkPaints.cubicTint': () => charged(inputs.cubicTintSource, document => walkPaints(document, 0, () => undefined)),
    'walkPaints.wrongLength': () => charged(inputs.wrongLengthSource, document => walkPaints(document, 0, () => undefined)),
    'walkPaints.inlineFilter': () => charged(inputs.inlineSource, document => walkPaints(document, 0, () => undefined)),
    'walkPaints.editedFontEveryDraw': () =>
      charged(inputs.editedFontSource, document => {
        editedFontWalk(document, 'every-draw');
      }),
    'walkPaints.editedFontOncePerState': () =>
      charged(inputs.editedFontSource, document => {
        editedFontWalk(document, 'once-per-state');
      }),
    'walkPaints.recordAfterEdit': () =>
      charged(inputs.recordAfterEditSource, document => {
        walkEditingAtFills(document, [setTo(document, 30, 31), setTo(document, 30, 31)]);
      }),
    'walkPaints.reusedRecordEdited': () =>
      charged(inputs.reusedRecordEditedSource, document => {
        walkEditingAtFills(document, [setTo(document, 30, 31)]);
      }),
    'walkPaints.editLog': () =>
      charged(inputs.editLogSource, document => {
        walkEditingAtFills(document, [
          () => {
            setTo(document, 30, 31)();
            setTo(document, 31, 30)();
            setTo(document, 30, 31)();
          },
        ]);
      }),
    'walkPaints.editEndsSharedNames': () =>
      charged(inputs.editLogSource, document => {
        setTo(document, 10, 10)();
        walkEditingAtFills(document, [setTo(document, 10, 10)]);
      }),
    'walkPaints.directFontValues': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.directFontValuesSource, { parsedObjectCacheBytes: 0 });
        return {
          documents: [document],
          call: () => {
            walkEditingAtFills(document, [setTo(document, 30, 31), setTo(document, 15, 16)]);
          },
        };
      }),
    'walkPaints.directFontPastBound': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.pastBoundPadSource, { parsedObjectCacheBytes: 0 });
        return {
          documents: [document],
          call: () => {
            walkEditingAtFills(document, [setTo(document, 30, 31)]);
          },
        };
      }),
    'walkPaints.directFontFormPastBound': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.pastBoundFormSource, { parsedObjectCacheBytes: 0 });
        return {
          documents: [document],
          call: () => {
            walkEditingAtFills(document, [setTo(document, 30, 31)]);
          },
        };
      }),
    'walkPaints.incomparableDirectFont': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.incomparableFontSource, { parsedObjectCacheBytes: 0 });
        return {
          documents: [document],
          call: () => {
            walkEditingAtFills(document, [setIncomparableFont(document)]);
          },
        };
      }),
    'walkPaints.readRangeGap': () =>
      charged(inputs.readRangeGapSource, document => {
        walkEditingAtFills(document, [setTo(document, 101, 133)]);
      }),
    'walkPaints.addedPastListed': () =>
      charged(inputs.addedPastListedSource, document => {
        walkEditingAtFills(document, [
          () => {
            expect(document.object(pdfArray([pdfInteger(500)])).objectNumber, 'The object added must take the number font A reads.').toBe(2_147_483_648);
          },
        ]);
      }),
    // At maxGlyphs 1 the walk is refused at the glyph the procedure shows, before it reads the form.
    'walkPaints.glyphsRefused': () =>
      charged(inputs.glyphProcedureTextSource, document => {
        expect(
          refusedForGlyphs(() => walkPaints(document, 0, () => undefined, { maxGlyphs: 1 })),
          'The walk must be refused with max-glyphs.',
        ).toBe(true);
      }),
    'walkPaints.stateOperandsRefused': () =>
      charged(inputs.graphicsStateOperandsSource, document => {
        let error: unknown;
        try {
          walkPaints(document, 0, () => undefined);
        } catch (error_: unknown) {
          if (error_ instanceof ResourceLimitError && error_.reason === 'max-processed-bytes') {
            throw error_;
          }
          error = error_;
        }
        expect(error).toBeInstanceOf(ResourceLimitError);
        expect(error).toMatchObject({ reason: 'graphics-state-operands' });
      }),
    'walkPaints.keptChains': () => charged(inputs.keptChainsSource, document => walkPaints(document, 0, () => undefined, { forms: 'once-per-state' })),
    'walkPaints.chargedChain': () => charged(inputs.chargedChainSource, document => walkPaints(document, 0, () => undefined, { forms: 'once-per-state' })),
    'walkPaints.unplacedForms': () => charged(inputs.unplacedFormsSource, document => walkPaints(document, 0, () => undefined, { forms: 'once-per-state' })),
    'walkPaints.redrawnTint': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.inheritedTintSource, { parsedObjectCacheBytes: TINT_CHAIN_CACHE_BYTES });
        return { documents: [document], call: () => walkPaints(document, 0, () => undefined) };
      }),
    'walkPaints.heldTintRefusal': () =>
      heldRefusalCharge(
        inputs.heldTintSource,
        document => walkPaints(document, 0, () => undefined, { maxHeldBytes: 49_823 }),
        'The tint transform must pass maxHeldBytes.',
      ),
    'walkPaints.sharedCMapProblems': () => charged(inputs.sharedCMapProblemsSource, document => walkPaints(document, 0, () => undefined)),
    'extractText.clips': () => charged(text, document => extractText(document, 0)),
    'extractText.narrowedClips': () => charged(inputs.narrowedClipsSource, document => extractText(document, 0)),
    'extractText.lineWithoutCurrentPoint': () => charged(inputs.lineWithoutPointSource, document => extractText(document, 0)),
    'extractText.colorantText': () => charged(inputs.colorantTextSource, document => extractText(document, 0)),
    'extractText.overprintedText': () => charged(inputs.overprintedTextSource, document => extractText(document, 0)),
    'extractText.groupedText': () => charged(inputs.groupedTextSource, document => extractText(document, 0)),
    'extractText.reloadedFont': () => charged(inputs.reloadedFontSource, document => extractText(document, 0)),
    'extractText.reloadedProgram': () => charged(inputs.reloadedProgramSource, document => extractText(document, 0)),
    'extractText.heldProgramRefusal': () =>
      heldRefusalCharge(inputs.heldProgramSource, document => extractText(document, 0, { maxHeldBytes: 36_907 }), 'The program must pass maxHeldBytes.'),
    'extractText.heldCidToGidRefusal': () =>
      heldRefusalCharge(inputs.heldCidToGidSource, document => extractText(document, 0, { maxHeldBytes: 49_809 }), 'The map must pass maxHeldBytes.'),
    'extractText.heldCidToGidWidthsRefusal': () =>
      heldRefusalCharge(
        inputs.heldCidToGidWidthsSource,
        document => extractText(document, 0, { maxHeldBytes: 114_704 }),
        'The lookups must pass maxHeldBytes beside the decoded map.',
      ),
    'extractText.droppedFontText': () => charged(inputs.droppedTextSource, document => extractText(document, 0)),
    'extractText.restoredFonts': () => charged(inputs.restoredFontsSource, document => extractText(document, 0)),
    'extractText.sharedCMapProblems': () => charged(inputs.sharedCMapProblemsSource, document => extractText(document, 0)),
    'extractText.sharedActualText': () => charged(inputs.sharedActualTextSource, document => extractText(document, 0)),
    // The two glyphs of the first Span share the reading of their MCIDs, and the string, parsed again for the second Span, is decoded again.
    'extractText.reparsedActualText': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.sharedActualTextSource, { parsedObjectCacheBytes: 0 });
        return { documents: [document], call: () => extractText(document, 0) };
      }),
    'extractText.smallText': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.smallTextSource, { parsedObjectCacheBytes: 0 });
        return {
          documents: [document],
          call: () => {
            expect(extractText(document, 0).glyphs.map(glyph => glyph.visible)).toStrictEqual([true, true]);
          },
        };
      }),
    'extractText.pageEdgeClip': () =>
      charged(inputs.pageEdgeClipSource, document => {
        expect(extractText(document, 0).glyphs.map(glyph => glyph.coreHidden)).toStrictEqual(['partly', 'entirely']);
      }),
    'extractText.capHeight': () => charged(inputs.capHeightSource, document => extractText(document, 0)),
    'walkPaints.restoredNumber': () => charged(inputs.restoredNumberSource, document => walkPaints(document, 0, () => undefined)),
    'extractText.droppedFontRecords': () => charged(inputs.droppedRecordsSource, document => extractText(document, 0)),
    'extractText.forgottenFontRecord': () => charged(inputs.forgottenRecordSource, document => extractText(document, 0)),
    'extractText.directFontForm': () => charged(inputs.directFontFormSource, document => extractText(document, 0)),
    'extractText.unsharedFontNames': () => charged(inputs.unsharedNamesSource, document => extractText(document, 0)),
    'extractText.writtenFontForm': () => charged(inputs.writtenFontFormSource, document => extractText(document, 0)),
    'extractText.cidWidths': () => charged(inputs.cidWidthsSource, document => extractText(document, 0)),
    'extractText.lostTextClip': () => charged(inputs.lostTextClipSource, document => extractText(document, 0)),
    'extractText.useCMapChain': () =>
      charged(inputs.useCMapChainSource, document => {
        const { glyphs } = extractText(document, 0);
        expect(glyphs.map(glyph => [glyph.cid, glyph.text])).toStrictEqual([
          [7, 'X'],
          [8, 'A'],
          [166, 'B'],
          [3, null],
          [0, null],
        ]);
      }),
    'extractText.sharedFontValues': () =>
      charged(inputs.sharedFontValuesSource, document => {
        const { glyphs } = extractText(document, 0);
        expect(glyphs.map(glyph => glyph.cid)).toStrictEqual([undefined, undefined, 1, 1]);
      }),
    'extractText.editedCharProcs': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.editedCharProcsSource);
        editCharProcs(document);
        return { documents: [document], call: () => extractText(document, 0) };
      }),
    'extractText.largeCollectionCid': () =>
      charged(inputs.largeCollectionCidSource, document => {
        const { glyphs } = extractText(document, 0, { cmapProvider: largeCollectionCidProvider });
        expect(glyphs.map(glyph => [glyph.cid, glyph.text])).toStrictEqual([
          [5, 'B'],
          [4_294_967_301, null],
        ]);
      }),
    'extractText.predefinedOrdering': () =>
      charged(inputs.predefinedOrderingSource, document => {
        const { glyphs } = extractText(document, 0, { cmapProvider: gbEucProvider });
        expect(glyphs.map(glyph => glyph.cid)).toStrictEqual([0x41]);
      }),
    'listColorants.paints': () => charged(paints, document => listColorants(document)),
    'listColorants.sharedCategories': () => charged(inputs.sharedCategoriesSource, document => listColorants(document)),
    'listColorants.sharedColorants': () => charged(inputs.sharedColorantsSource, document => listColorants(document)),
    'listColorants.sharedPages': () => charged(inputs.sharedPagesSource, document => listColorants(document)),
    'listColorants.keptFonts': () => charged(inputs.reloadedFontSource, document => listColorants(document)),
    'listColorants.sharedCMapProblems': () => charged(inputs.sharedCMapProblemsSource, document => listColorants(document)),
    // The page of heldCidToGidSource under a maxHeldBytes of 113,706, one short of the 657 bytes listColorants holds before the map with no parsed object kept and the 113,050 its decoder's buffer of 65,536 bytes beside the 32,768 it replaces counts at 1.15 times: refused growing that buffer, charged the 32,768 bytes it wrote.
    'listColorants.heldCidToGidRefusal': () =>
      heldRefusalCharge(inputs.heldCidToGidSource, document => listColorants(document, { maxHeldBytes: 113_706 }), 'The map must pass maxHeldBytes.'),
    // The page of heldCidToGidWidthsSource under a maxHeldBytes of 131,812, one short of the 657 bytes listColorants holds before the map with no parsed object kept and the 131,156 that the 40,000 bytes of the decoded map and the 74,048 of the W and W2 lookups count at 1.15 times: the W2 lookup is refused as it is built, charged what the load read before it.
    'listColorants.heldCidToGidWidthsRefusal': () =>
      heldRefusalCharge(
        inputs.heldCidToGidWidthsSource,
        document => listColorants(document, { maxHeldBytes: 131_812 }),
        'The lookups must pass maxHeldBytes beside the decoded map.',
      ),
    'listFonts.text': () => charged(text, document => listFonts(document)),
    'listFonts.sharedCategories': () => charged(inputs.sharedCategoriesSource, document => listFonts(document)),
    'listFonts.sharedPages': () => charged(inputs.sharedPagesSource, document => listFonts(document)),
    'listFonts.keptFonts': () => charged(inputs.reloadedFontSource, document => listFonts(document)),
    'listFonts.sharedCMapProblems': () => charged(inputs.sharedCMapProblemsSource, document => listFonts(document)),
    'listFonts.reusedTags': () => charged(inputs.reusedTagsSource, document => listFonts(document)),
    // The page of reloadedFontSource under a maxHeldBytes that holds one of its fonts of 90,000 values and not two, so that each font is dropped for the next, charged its count, and read again when the content selects it.
    'listFonts.heldFonts': () => charged(inputs.reloadedFontSource, document => listFonts(document, { maxHeldBytes: 12_000_000 })),
    // Each glyph is looked at on the second page too, where one draws an image and the other can be read.
    'listFonts.inheritingGlyphs': () =>
      charged(inputs.inheritingGlyphsSource, document => {
        expect(listFonts(document, { shownOn: false }).fonts[0]?.type3?.glyphs, 'Both pages must tell of the glyphs.').toBe('image');
      }),
    // Reads the names of the three Type 0 fonts of the file for the subset tags they hold, and neither of the CMaps they share.
    'embedFont.fontNames': () =>
      charged(inputs.sharedCMapProblemsSource, document =>
        embedFont(document, parseOpenTypeFont(syntheticTrueType({ name: 'Test', glyphs: [{ advance: 1000 }, { advance: 600 }], characters: [[65, 1]] }))),
      ),
    'placePage.paints': () => charged(paints, document => placePage(createDocument(), document, 0)),
    'placePage.structureBytes': () => placedStructureBytes(paints),
    'placePage.parts': () => charged(inputs.placeSource, document => placePage(createDocument(), document, 0)),
    'placePage.partsStructureBytes': () => placedStructureBytes(inputs.placeSource),
    'placePage.arrayStructureBytes': () => placePage(createDocument(), loadDocument(inputs.indirectContentsSource), 0).placement.structureBytes,
    'placePage.segments': () => drawnPlacement(paintsSegments, inputs.objectsSource),
    'placePage.loadedTarget': () => drawnPlacement(inputs.placeSource, inputs.targetSource),
    // The placed fonts carry subset tags, so the names of the target's three Type 0 fonts are read, and neither of the CMaps they share.
    'placePage.fontNames': () => drawnPlacement(inputs.reusedTagsSource, inputs.sharedCMapProblemsSource),
    // The unreached group B is copied and the source Order read, then projected into the target's Order on the draw.
    'placePage.mergeAllLoadedTarget': () => drawnPlacement(inputs.mergeAllSource, inputs.targetSource, { optionalContent: 'merge-all' }),
    'placePage.mergeAllStructureBytes': () => placedStructureBytes(inputs.mergeAllSource, { optionalContent: 'merge-all' }),
    // The page filtered to group A: one stream, three streams joined, and a form drawn outside any group, in B and under a transformation, filtered once and counted at both kept draws.
    'placePage.selectionSingle': () =>
      charged(inputs.selectionSingleSource, document => placePage(createDocument(), document, 0, { optionalContent: { on: [pdfReference(20, 0)] } })),
    'placePage.selectionStreams': () =>
      charged(inputs.selectionStreamsSource, document => placePage(createDocument(), document, 0, { optionalContent: { on: [pdfReference(20, 0)] } })),
    'placePage.selectionForm': () =>
      charged(inputs.selectionFormSource, document => placePage(createDocument(), document, 0, { optionalContent: { on: [pdfReference(20, 0)] } })),
    'placePage.selectionMembership': () =>
      charged(inputs.selectionMembershipSource, document => placePage(createDocument(), document, 0, { optionalContent: { on: [pdfReference(20, 0)] } })),
    // The deepest chain of Type 3 fonts written directly whose copied Resources nest within the default maxNesting; one more font is refused with max-nesting.
    'placePage.selectionFontChain': () =>
      charged(inputs.selectionFontChainSource, document => placePage(createDocument(), document, 0, { optionalContent: { on: [] } })),
    // The same chain with only its deepest Resources pruned, discovered from the page down, so that each holder above them is found to differ only once the one below it is.
    'placePage.selectionDeepFontChain': () =>
      charged(inputs.selectionDeepFontChainSource, document => placePage(createDocument(), document, 0, { optionalContent: { on: [] } })),
    // What several names or objects share is read, and copied when the selection changes it, once.
    'placePage.selectionSharedState': () =>
      charged(inputs.selectionSharedStateSource, document => placePage(createDocument(), document, 0, { optionalContent: { on: [] } })),
    'placePage.selectionSharedCategories': () =>
      charged(inputs.selectionSharedCategoriesSource, document => placePage(createDocument(), document, 0, { optionalContent: { on: [] } })),
    // Each alternate image of a hidden one is charged up to the first the selection shows.
    'placePage.selectionAlternates': () =>
      charged(inputs.selectionAlternatesSource, document => placePage(createDocument(), document, 0, { optionalContent: { on: [pdfReference(21, 0)] } })),
    'placePage.sharedObjects': () => charged(inputs.sharedPlacementSource, document => placePage(createDocument(), document, 0)),
    // Each application is charged for the groups it applies to, in the source, in the target and on the draw.
    'placePage.sharedApplications': () => drawnPlacement(inputs.sharedApplicationsSource, inputs.sharedApplicationsSource),
    // The JPEG's data stays in the source and is read again for the read of the save; with 'copy' the placement reads it into the target a page at a time.
    'placePage.pagedView': () => placedPagedCharge('view'),
    'placePage.pagedCopy': () => placedPagedCharge('copy'),
    'placePage.pagedViewRenderRefused': refusedPagedView,
    // A document placing itself reads its catalog Version only to decode a group name marked as UTF-8.
    'placePage.selfUtf8GroupName': () =>
      charged(inputs.selfPlacementVersionSource, document => {
        expect(
          placePage(document, document, 0).placement.optionalContent.groups.map(group => group.name),
          'The catalog Version 2.0 must be read.',
        ).toStrictEqual(['A']);
      }),
    // The same placement of a group named by a string not marked as UTF-8 leaves the catalog Version unread.
    'placePage.selfPdfDocGroupName': () =>
      charged(inputs.selfPlacementPdfDocSource, document => {
        expect(placePage(document, document, 0).placement.optionalContent.groups.map(group => group.name)).toStrictEqual(['A']);
      }),
    'convertToCmyk.paints': () => charged(paints, document => convertToCmyk(document, conversionOptions)),
    'convertToCmyk.sharedCategories': () => charged(inputs.conversionCategoriesSource, document => convertToCmyk(document, conversionOptions)),
    // A second conversion of the same document reads the profiles the first one read, so whether those reads are charged again is pinned here.
    'convertToCmyk.secondCall': () =>
      chargedOn(() => {
        const document = loadDocument(paints);
        convertToCmyk(document, conversionOptions);
        return {
          documents: [document],
          call: () => {
            convertToCmyk(document, conversionOptions);
          },
        };
      }),
    // Two names for one DeviceN space sample its tint transform once, and the forms and appearances that take the same new Resources copy their entries once; the Separation space and the shading in Resources that two pages share are sampled once too.
    'convertToCmyk.shared': () => charged(inputs.sharedConversionSource, document => convertToCmyk(document, conversionOptions)),
    // The functions and meshes of a page, in which each function is sampled once however often it is named.
    'convertToCmyk.functions': () => charged(inputs.conversionFunctionsSource, document => convertToCmyk(document, conversionOptions)),
    // A curved patch in small coordinates, which is divided for its shape as one in large coordinates is.
    'convertToCmyk.smallMesh': () => charged(inputs.smallMeshSource, document => convertToCmyk(document, conversionOptions)),
    // Patches that the two triangles between their corners meet at the middles of the sides alone, or cover beside an inward corner.
    'convertToCmyk.returningMesh': () => charged(inputs.returningMeshSource, document => convertToCmyk(document, conversionOptions)),
    // A Shading and a Pattern category that a page and a form name, whose entries are gone through again for the form.
    'convertToCmyk.sharedShadings': () => charged(inputs.sharedShadingsSource, document => convertToCmyk(document, conversionOptions)),
    // The same with a DefaultRGB of the form's own, whose categories are looked through for the shading that takes two spaces.
    'convertToCmyk.defaultShadings': () => charged(inputs.defaultShadingsSource, document => convertToCmyk(document, conversionOptions)),
    // A shading that takes two DefaultRGB spaces in its Colorants alone, each of which is resolved for the page and for the form.
    'convertToCmyk.shadingColorants': () => charged(inputs.shadingColorantsSource, document => convertToCmyk(document, conversionOptions)),
    // An image of a calibrated mask, whose colours are evaluated for their luminosity.
    'convertToCmyk.calibratedMask': () =>
      charged(inputs.calibratedMaskSource, document => convertToCmyk(document, { ...conversionOptions, luminosityGroups: 'gray' })),
    // Pages that share Resources, categories and appearances, under a luminosity mask whose group and form are copied with gray images.
    'convertToCmyk.sharedPages': () => charged(inputs.sharedPagesSource, document => convertToCmyk(document, conversionOptions)),
    'convertToCmyk.maskImageBytes': () => {
      const document = loadDocument(inputs.sharedPagesSource);
      const budget = createBudget([document]);
      budget.run(() => convertToCmyk(document, conversionOptions));
      return budget.imageBytes.spent;
    },
    // A Matte refuses the conversion once the samples of the soft mask are counted and read.
    'convertToCmyk.matteImageBytes': () => {
      const document = loadDocument(inputs.matteSource);
      const budget = createBudget([document]);
      budget.run(() => {
        expect(() => convertToCmyk(document, conversionOptions)).toThrow(UnsupportedFeatureError);
      });
      return budget.imageBytes.spent;
    },
    // The page whose image was converted and not saved, which drawing converts again.
    'renderPage.convertedImage': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.convertedImageSource);
        convertToCmyk(document, conversionOptions);
        return {
          documents: [document],
          call: () => {
            expect(renderPage(document, 0, { size: PPI_72 }).warnings, 'The page must be drawn without a warning.').toStrictEqual([]);
          },
        };
      }),
    'convertToCmyk.imageBytes': () => {
      const document = loadDocument(paints);
      const budget = createBudget([document]);
      budget.run(() => convertToCmyk(document, conversionOptions));
      return budget.imageBytes.spent;
    },
    // An image whose last filter ends before the output of the one before it, which decodes no further than its rows and one chunk past them.
    'convertToCmyk.chainedImage': () => charged(inputs.chainedConversionSource, document => convertToCmyk(document, conversionOptions)),
    // Images behind arrays of filters, whose items are charged each time their names are read.
    'convertToCmyk.filteredImages': () => charged(inputs.filteredImagesSource, document => convertToCmyk(document, conversionOptions)),
    // A category whose names two pages look through for a free one, whose entries are charged once for both.
    'convertToCmyk.inlineNames': () => charged(inputs.inlineNamesSource, document => convertToCmyk(document, conversionOptions)),
    'convertToCmyk.sharedPatternSpace': () => charged(inputs.sharedPatternSpaceSource, document => convertToCmyk(document, conversionOptions)),
    // Images that conversion leaves encoded, whose Filter arrays the image pass reads for each, the paint scan for one in a form and the mask pass for one in a mask, each read charging every item.
    'convertToCmyk.filterNames': () => charged(inputs.filterNamesSource, document => convertToCmyk(document, conversionOptions)),
    // The form is read and converted for each page, whose resources give the space its inline image names another size.
    'convertToCmyk.namedSpaces': () => charged(inputs.comparedSpacesSourceA, document => convertToCmyk(document, conversionOptions)),
    // The mask group is read with the resources of both pages, which convert it alike, and the state of the form's mask is looked up once for the two.
    'convertToCmyk.sharedMask': () => charged(inputs.sharedMaskSource, document => convertToCmyk(document, conversionOptions)),
    // An option the call refuses by itself is refused before the call reads the document or its profiles.
    'convertToCmyk.invalidScanSteps': () => {
      const document = loadDocument(paints);
      const budget = createBudget([document]);
      budget.run(() => {
        expect(() => convertToCmyk(document, { ...conversionOptions, maxCarrierScanSteps: -1 })).toThrow(InvalidArgumentError);
      });
      return budget.processedBytes.spent;
    },
    // A save of a converted image generates it to write the file, which also derives the identifier, and again for each read of the result.
    'save.convertedImage': () => convertedSave(inputs.convertedImageSource, {}, []),
    // A save that discards its packed layout writes the unpacked one with the image length the packed layout measured, so it generates the image once to write the file and once more for the read.
    'save.convertedImageFallback': () =>
      convertedSave(inputs.convertedImageFallbackSource, { mode: 'full', objectStreams: 'generate' }, ['object-streams-skipped']),
    'save.full': () => charged(paints, document => edited(document).save({ mode: 'full' }).toBytes()),
    'save.fullPacked': () => charged(paints, document => edited(document).save({ mode: 'full', objectStreams: 'generate' }).toBytes()),
    'save.unusedTableEntries': () => charged(inputs.unusedTableSource, document => document.save({ mode: 'full' }).toBytes()),
    'save.incremental': () => charged(paints, document => edited(document).save({ mode: 'incremental' }).toBytes()),
    'save.incrementalHeadersOnRead': () =>
      chargedOn(() => {
        const document = loadDocument(paints, { headerValidation: 'on-read' });
        return {
          documents: [document],
          call: () => {
            edited(document).save({ mode: 'incremental' }).toBytes();
          },
        };
      }),
    'save.incrementalAddedObject': () =>
      chargedOn(() => {
        const document = loadDocument(paints, { parsedObjectCacheBytes: 0 });
        document.object(pdfInteger(1));
        return {
          documents: [document],
          call: () => {
            document.save({ mode: 'incremental' }).toBytes();
          },
        };
      }),
    // The second append reads nothing of the content the first isolated.
    'appendContent.isolated': () =>
      charged(inputs.ownResourcesSource, document => {
        for (const width of [2, 3]) {
          document.page(0).appendContent(content => {
            content.lineWidth(width);
          });
        }
      }),
    // Each page's resources are read once to tell that no other page shares them, and again only where an addition edited them.
    'addResource.everyPage': () =>
      charged(inputs.ownResourcesSource, document => {
        for (let index = 0; index < 4; index++) {
          document.page(index).addResource('ExtGState', pdfDictionary());
        }
      }),
    // The same additions made from inside a walk under a maxHeldBytes that does not hold the table of what the pages reach, so that each question reads every page again.
    'addResource.heldPages': () =>
      charged(inputs.ownResourcesSource, document =>
        walkPaints(
          document,
          0,
          () => {
            for (let index = 0; index < 4; index++) {
              document.page(index).addResource('ExtGState', pdfDictionary());
            }
          },
          { maxHeldBytes: 2680 },
        ),
      ),
    // The fourth page's Resources is set between additions to the first two, so that the second addition looks through what the table keeps of the four pages for the one to read again.
    'addResource.editedElsewhere': () =>
      charged(inputs.ownResourcesSource, document => {
        document.page(0).addResource('ExtGState', pdfDictionary());
        document.set(pdfReference(41, 0), pdfDictionary());
        document.page(1).addResource('ExtGState', pdfDictionary());
      }),
    // The second append names the state the first added, which it reads in the page's ExtGState.
    'appendContent.repeatedState': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.toleratedFormSource, { parsedObjectCacheBytes: 0 });
        return {
          documents: [document],
          call: () => {
            for (let index = 0; index < 2; index++) {
              document.page(0).appendContent(content => {
                content.graphicsState({ fillAlpha: 0.25 });
              });
            }
          },
        };
      }),
    // A read of object 8 refused once ends the first call, whose read of the BleedBox reported the damaged object stream; the second reports it again by decoding it again for the TrimBox, which the first had read from it as well.
    'box.afterRefusal': () =>
      chargedOn(() => {
        let refusing = false;
        const document = loadDocument(inputs.damagedBoxSource, {
          beforeRead: ({ objectNumber }) => {
            if (refusing && objectNumber === 8) {
              refusing = false;
              throw new RangeError('not yet');
            }
          },
        });
        refusing = true;
        expect(() => document.page(0).boxes(), 'The first read must be refused.').toThrow(expect.objectContaining({ reason: 'read-refused' }));
        return {
          documents: [document],
          call: () => {
            document.page(0).box('TrimBox');
          },
        };
      }),
    // The save rewrites the tolerated file, so it reads the form for signatures, and the source's boxes to tell that the TrimBox lay inside the MediaBox the page inherited.
    'save.toleratedForm': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.toleratedFormSource, { parsedObjectCacheBytes: 0 });
        document.page(0).setBox('MediaBox', rect(pt(0), pt(0), pt(100), pt(100)));
        return {
          documents: [document],
          call: () => {
            document.save().toBytes();
          },
        };
      }),
    // The file declares PDF 1.2, older than the colour space and the gradient, so the save reads the catalog to raise the version, though nothing draws with either.
    'save.undrawnGradient': () =>
      chargedOn(() => {
        const input = paints.slice();
        input[7] = 0x32;
        const document = loadDocument(input, { parsedObjectCacheBytes: 0 });
        const space = document.iccBased({ profile: srgbProfileBytes() });
        document.shading({
          kind: 'axial',
          start: [0, 0],
          end: [10, 0],
          stops: [
            { offset: 0, color: space.color(1, 0, 0) },
            { offset: 1, color: space.color(0, 0, 1) },
          ],
        });
        return {
          documents: [document],
          call: () => {
            document.save({ mode: 'incremental' }).toBytes();
          },
        };
      }),
    // The original file stays in the source, read again for the read of the result and charged no processed bytes.
    'save.pagedIncremental': () => chargedPaged(document => edited(document).save({ mode: 'incremental' }).toBytes()),
    // The unchanged objects stay in the source, read again for the read of the result and charged no processed bytes; the packed save reads the objects it writes again from the source.
    'save.pagedFull': () => chargedPaged(document => edited(document).save({ mode: 'full' }).toBytes()),
    'save.pagedFullPacked': () => chargedPaged(document => edited(document).save({ mode: 'full', objectStreams: 'generate' }).toBytes()),
    'save.pagedFullPackedReadRefused': refusedPagedPackedSave,
    'checkPdfX4.paints': () => charged(paints, document => checkPdfX4(document)),
    'checkPdfX4.paintsWithoutCache': () =>
      chargedOn(() => {
        const document = loadDocument(paints, { parsedObjectCacheBytes: 0 });
        return {
          documents: [document],
          call: () => {
            checkPdfX4(document);
          },
        };
      }),
    'checkPdfX4.inlineLzwAppearancesWithoutCache': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.inlineLzwAppearancesSource, { parsedObjectCacheBytes: 0 });
        return {
          documents: [document],
          call: () => {
            checkPdfX4(document);
          },
        };
      }),
    'checkPdfX4.sharedAppearancesWithoutCache': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.sharedAppearancesSource, { parsedObjectCacheBytes: 0 });
        return {
          documents: [document],
          call: () => {
            checkPdfX4(document);
          },
        };
      }),
    'checkPdfX4.severalIntentsWithoutCache': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.severalIntentsSource, { parsedObjectCacheBytes: 0 });
        return {
          documents: [document],
          call: () => {
            checkPdfX4(document);
          },
        };
      }),
    // The second page finds the shared array opaque without reading it.
    'preparePdfX4Pages.sharedAnnots': () =>
      charged(inputs.sharedAnnotsSource, document => {
        expect(preparePdfX4Pages(document).addedPageGroups, 'Both pages must be read to their end.').toStrictEqual([]);
      }),
    // The form takes the resources of the page, so each page reads the shared array.
    'preparePdfX4Pages.pageDependentAnnots': () =>
      charged(inputs.pageDependentAnnotsSource, document => {
        expect(preparePdfX4Pages(document).addedPageGroups, 'Both pages must be read to their end.').toStrictEqual([]);
      }),
    'checkPdfX4.javascriptNameTreeWithoutCache': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.javascriptNameTreeSource, { parsedObjectCacheBytes: 0 });
        return {
          documents: [document],
          call: () => {
            checkPdfX4(document);
          },
        };
      }),
    'checkPdfX4.lzwFilterFoundWithoutCache': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.lzwFilterFoundSource, { parsedObjectCacheBytes: 0 });
        return {
          documents: [document],
          call: () => {
            checkPdfX4(document);
          },
        };
      }),
    // The form is read with the resources of both pages, which read it apart, and the second page, whose reading holds the LZW image, is searched for it in vain; the glyph procedure is read with those of both fonts.
    'checkPdfX4.unreachedSpace': () =>
      charged(inputs.unreachedSpaceSource, document => {
        expect(checkPdfX4(document).findings.find(({ rule }) => rule === 'X4-LZW')?.status, 'No page must show an LZW image.').toBe('passed');
      }),
    'readMetadata.xmpPacket': () =>
      charged(inputs.xmpPacketSource, document => {
        expect(readMetadata(document, { scope: 'catalog' }).xmp, 'The packet must be read.').toHaveProperty('packet');
      }),
    // The object is parsed for the orphan check and once in the scan, not once for each header.
    'readMetadata.packetHeadersInOneObject': () =>
      charged(inputs.packetHeadersSource, document => {
        expect(readMetadata(document).packets, 'Each header must be found.').toMatchObject({ scanned: { insideOtherStreams: 10 } });
      }),
    'setMetadata.xmpPacket': () =>
      charged(inputs.xmpPacketSource, document => {
        setMetadata(document, { modificationDate: metadataDate });
      }),
    'setMetadata.givenInstanceId': () =>
      charged(inputs.xmpPacketSource, document => {
        setMetadata(document, { modificationDate: metadataDate }, { instanceId: 'uuid:given' });
      }),
    'save.afterSetMetadata': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.xmpPacketSource);
        setMetadata(document, { modificationDate: metadataDate });
        return {
          documents: [document],
          call: () => {
            document.save().toBytes();
          },
        };
      }),
    'compareDocuments.pages': () =>
      chargedOn(() => {
        const a = loadDocument(inputs.compareSourceA);
        const b = loadDocument(inputs.compareSourceB);
        return {
          documents: [a, b],
          call: () => {
            compareDocuments(a, b);
          },
        };
      }),
    // The first page compares the shared objects, and the later pages report what differs in them again.
    'compareDocuments.sharedObjects': () =>
      chargedOn(() => {
        const a = loadDocument(inputs.compareSharedSourceA);
        const b = loadDocument(inputs.compareSharedSourceB);
        return {
          documents: [a, b],
          call: () => {
            compareDocuments(a, b);
          },
        };
      }),
    // The strings and streams compared are longer together than both files, and the last stream is hashed against one the second document produces.
    'compareDocuments.storedBytesAgain': () =>
      chargedOn(() => {
        const a = loadDocument(inputs.compareAgainSourceA);
        const b = loadDocument(inputs.compareAgainSourceB);
        internalsOf(b)?.objects.setProduced(pdfReference(12, 0), new PdfDictionaryEntries(), function* produce() {
          yield new Uint8Array(100);
        });
        return {
          documents: [a, b],
          call: () => {
            compareDocuments(a, b);
          },
        };
      }),
    // Of the 36,000 bytes the first page compares as stored, those past the length of both files are charged; of the 36,000 the second compares decoded, those past 24,000, and of the 30,000 the third compares, those past 6,000.
    'compareDocuments.contentAgain': () =>
      chargedOn(() => {
        const a = loadDocument(inputs.comparePairedSourceA);
        const b = loadDocument(inputs.comparePairedSourceB);
        return {
          documents: [a, b],
          call: () => {
            expect(compareDocuments(a, b, { include: ['content'] }).equal, 'All of the content must be compared.').toBe(true);
          },
        };
      }),
    // The second read of the font sets the Resources the first document read before it, so the second page compares the graphics states again, and the seventh, for the fonts of that page, sets the font, so the third page works out its identity again.
    'compareDocuments.editedWhileRead': () =>
      chargedOn(() => {
        let reads = 0;
        const edits = new Map<number, () => void>();
        const options: LoadOptions = {
          parsedObjectCacheBytes: 0,
          beforeRead: ({ objectNumber }) => {
            if (objectNumber === 11) {
              reads++;
              edits.get(reads)?.();
            }
          },
        };
        const a = loadDocument(inputs.compareEditedSourceA, options);
        const b = loadDocument(inputs.compareEditedSourceB, options);
        const [resources, font] = [a.get(pdfReference(10, 0)), a.get(pdfReference(11, 0))];
        return {
          documents: [a, b],
          call: () => {
            reads = 0;
            edits.set(2, () => {
              a.set(pdfReference(10, 0), resources);
            });
            edits.set(7, () => {
              a.set(pdfReference(11, 0), font);
            });
            const { equal } = compareDocuments(a, b, { include: ['resources', 'fonts'] });
            expect([equal, reads], 'Every page must read the font of each document that no edit has set.').toStrictEqual([true, 10]);
          },
        };
      }),
    // The second document's read of object 4 sets an object of the first that nothing leads to, after which each two values the files lead to together are still compared once.
    'compareDocuments.sharedAfterEdit': () =>
      chargedOn(() => {
        let edits = 0;
        const a = loadDocument(inputs.compareSharedAfterEditSourceA);
        const b = loadDocument(inputs.compareSharedAfterEditSourceB, {
          beforeRead: ({ objectNumber }) => {
            if (objectNumber === 4) {
              edits++;
              a.set(pdfReference(5, 0), pdfInteger(1));
            }
          },
        });
        return {
          documents: [a, b],
          call: () => {
            const { equal } = compareDocuments(a, b, { include: ['documentAttributes'] });
            expect([equal, edits], 'The first document must be edited once.').toStrictEqual([true, 1]);
          },
        };
      }),
    // The filters' parameters are compared item by item, each item of the encoding's Differences is charged the second reference it leads through, and its name is charged by its length past the length of both files.
    'compareDocuments.filtersAndEncodings': () =>
      chargedOn(() => {
        const a = loadDocument(inputs.compareEncodedSourceA);
        const b = loadDocument(inputs.compareEncodedSourceB);
        return {
          documents: [a, b],
          call: () => {
            compareDocuments(a, b);
          },
        };
      }),
    // The form is compared for each page and the glyph procedure for each font, since the third byte of their images is a sample in the space of three components alone.
    'compareDocuments.namedSpaces': () =>
      chargedOn(() => {
        const a = loadDocument(inputs.comparedSpacesSourceA);
        const b = loadDocument(inputs.comparedSpacesSourceB);
        return {
          documents: [a, b],
          call: () => {
            expect(compareDocuments(a, b).differences, 'The second page and font must differ alone.').toHaveLength(2);
          },
        };
      }),
    // The two differences that say the first page cannot read the form fill maxDifferences, and are gone through for one more once the second page has read it.
    'compareDocuments.readElsewhere': () =>
      chargedOn(() => {
        const a = loadDocument(inputs.readElsewhereSourceA);
        const b = loadDocument(inputs.readElsewhereSourceB);
        return {
          documents: [a, b],
          call: () => {
            expect(compareDocuments(a, b, { maxDifferences: 2 }).differences, 'The second page must differ in its Properties alone.').toHaveLength(1);
          },
        };
      }),
    // A string marked as UTF-8 reads the catalog Version, whose indirect object the load left unread.
    'readTextString.indirectVersion': () =>
      charged(inputs.indirectVersionSource, document => {
        expect(readTextString(document, Uint8Array.of(0xef, 0xbb, 0xbf, 0x41)).encoding, 'The catalog Version 2.0 must be read.').toBe('utf8');
      }),
    // The groups, their names and usage and the Order arrays are read once each, the labelled array reached twice included.
    'listOptionalContent.groupsAndOrder': () =>
      charged(inputs.optionalContentSource, document => {
        expect(
          listOptionalContent(document).groups.map(({ name }) => name?.text),
          'The three groups must be read.',
        ).toStrictEqual(['Cut', '白', 'Varnish']);
      }),
    // Both pages' content, the form at each draw, and the annotation's appearance are decoded and walked.
    'listOptionalContent.pages': () =>
      charged(inputs.optionalContentPagesSource, document => {
        const { groups, unlayeredPaintOn } = listOptionalContent(document);
        expect(
          groups.map(({ namedOn, paintedOn }) => [namedOn, paintedOn]),
          'Each group must be named and painted on its pages.',
        ).toStrictEqual([
          [[0], [0]],
          [[0], [0]],
          [[0, 1], [1]],
        ]);
        expect(unlayeredPaintOn, 'The second page fills outside optional content.').toStrictEqual([1]);
      }),
    // The output intent shares object 12, after decoding object 11, whose N is 4 too, once for its two names, and not object 10, whose N is 3.
    'writeGtsPdfxOutputIntent.pageProfile': () =>
      charged(inputs.pageProfileSource, document => {
        const { profile } = writeGtsPdfxOutputIntent(document, { outputProfile: outputProfileBytes, ...conversionOptions.outputIntent });
        expect(profile, 'The intent must share the page space stream that holds the profile.').toStrictEqual(pdfReference(12, 0));
      }),
    'writeGtsPdfxOutputIntent.utf8Text': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.utf8TextSource, { parsedObjectCacheBytes: 0 });
        return {
          documents: [document],
          call: () => {
            writeGtsPdfxOutputIntent(document, { outputProfile: outputProfileBytes, ...conversionOptions.outputIntent });
          },
        };
      }),
    // The second page reaches object 4 through the reference the first page searched, so with no parsed-object cache the search still parses object 4 and its entries, and decodes object 12, once.
    'writeGtsPdfxOutputIntent.sharedColorSpace': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.sharedColorSpaceSource, { parsedObjectCacheBytes: 0 });
        return {
          documents: [document],
          call: () => {
            const { profile } = writeGtsPdfxOutputIntent(document, { outputProfile: outputProfileBytes, ...conversionOptions.outputIntent });
            expect(profile, 'The intent must embed a stream of its own.').toStrictEqual(pdfReference(13, 0));
          },
        };
      }),
    ...Object.fromEntries(
      (['geometry', 'resourcesEntry'] as const).map(method => [
        `page.${method}`,
        // The second page of `placeSource` inherits its MediaBox and Resources from the page tree root, which with no parsed-object cache is parsed again, with the Resources object, at each call.
        () =>
          chargedOn(() => {
            const document = loadDocument(inputs.placeSource, { parsedObjectCacheBytes: 0 });
            return {
              documents: [document],
              call: () => {
                document.page(1)[method]();
              },
            };
          }),
      ]),
    ),
    'prepareFlateImage.png': () =>
      smallestLimit(maxProcessedBytes =>
        prepareFlateImage(
          {
            width: 4,
            height: 3,
            components: 1,
            bitsPerComponent: 8,
            data: deflateZlib(inputs.pngRows),
            decodeParms: { predictor: 12, columns: 4, colors: 1, bitsPerComponent: 8 },
          },
          { maxProcessedBytes },
        ),
      ),
    'prepareJpegImage.rgb': () =>
      smallestLimit(maxProcessedBytes =>
        prepareJpegImage({ width: 8, height: 8, components: 3, bitsPerComponent: 8, data: inputs.jpeg }, { maxProcessedBytes }),
      ),
    'budget.firstEntry': () => twoEntries()[0],
    'budget.bothEntries': () => twoEntries()[1],
    'budget.refusedInside': refusedInside,
    'renderPage.rectangleFill': () => rendered(inputs.rectangleFillSource),
    'renderPage.largeCidWidths': () => rendered(inputs.largeCidWidthsSource, { size: { kind: 'resolution', pixelsPerInch: 144 } }),
    'renderPage.useCMapChain': () => rendered(inputs.useCMapChainSource),
    'renderPage.largeCidVerticalMetrics': () => rendered(inputs.largeCidVerticalMetricsSource, { size: { kind: 'resolution', pixelsPerInch: 144 } }),
    'renderPage.curveFill': () => rendered(inputs.curveFillSource),
    'renderPage.tallCombFill': () => drawn(inputs.tallCombFillSource),
    'renderPage.wideCombFill': () => drawn(inputs.wideCombFillSource),
    'renderPage.overlappingFill': () => rendered(inputs.overlappingFillSource),
    'renderPage.rectangleClips': () => rendered(inputs.rectangleClipsSource),
    'renderPage.maskClips': () => rendered(inputs.maskClipsSource),
    'renderPage.trueTypeText': () => rendered(inputs.trueTypeTextSource),
    // Q, 4 points, and Q_alt, 3 points, which the program's post table alone names: each outline read once, and each draw charged its points.
    'renderPage.postNamedGlyph': () => rendered(inputs.postNamedGlyphSource),
    'renderPage.compositeGlyph': () => rendered(inputs.compositeGlyphSource),
    'renderPage.damagedGlyphs': () => rendered(inputs.damagedGlyphsSource),
    'renderPage.textClip': () => rendered(inputs.textClipSource),
    'renderPage.cffText': () => rendered(inputs.cffTextSource),
    'renderPage.providedFont': () => rendered(inputs.providedFontSource, { fontProvider: () => inputs.trueTypeProgram }),
    'renderPage.providedSymbol': () => rendered(inputs.providedSymbolSource, { fontProvider: () => inputs.providedSymbolProgram }),
    'renderPage.tintTransforms': () => rendered(inputs.tintSource),
    'renderPage.shading': () => rendered(inputs.shadingSource),
    'renderPage.radialShading': () => drawn(inputs.radialShadingSource),
    'renderPage.functionShading': () => drawn(inputs.functionShadingSource),
    'renderPage.freeFormMesh': () => drawn(inputs.freeFormMeshSource),
    'renderPage.latticeMesh': () => drawn(inputs.latticeMeshSource),
    'renderPage.patchMesh': () => drawn(inputs.patchMeshSource),
    'renderPage.unequalPatchMesh': () => drawn(inputs.unequalPatchMeshSource),
    'renderPage.repeatedMesh': () => drawn(inputs.repeatedMeshSource),
    'renderPage.mismatchedShading': () => rendered(inputs.mismatchedShadingSource),
    'renderPage.shadingPattern': () => drawn(inputs.shadingPatternSource),
    'renderPage.tilingPattern': () => drawn(inputs.tilingPatternSource),
    'renderPage.tilingPatternReach': () => drawn(inputs.tilingPatternReachSource),
    'renderPage.rowScannedFillStroke': () => drawn(inputs.rowScannedFillStrokeSource, { maxRenderBytes: 103_842 }),
    'renderPage.rowScannedShading': () => drawn(inputs.rowScannedShadingSource, { maxRenderBytes: 200_000 }),
    'renderPage.editedAnnotations': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.editedAnnotationsSource);
        editAnnotations(document);
        return {
          documents: [document],
          call: () => {
            renderPage(document, 0, { size: PPI_72 });
          },
        };
      }),
    'renderPage.providedCMap': () => rendered(inputs.predefinedOrderingSource, { cmapProvider: gbEucProvider }),
    'renderPage.rowScannedTiling': () => drawn(inputs.rowScannedTilingSource, { maxRenderBytes: 201_424 }),
    'renderPage.rowScannedTextClip': () => rendered(inputs.rowScannedTextClipSource, { maxRenderBytes: 39_624 }),
    'renderPage.rowScannedMaskClip': () => drawn(inputs.rowScannedMaskClipSource, { maxRenderBytes: 130_512 }),
    'renderPage.repeatedShading': () => rendered(inputs.repeatedShadingSource),
    'renderPage.heldShownString': () => rendered(inputs.heldShownStringSource, { maxHeldBytes: 30_000 }),
    'renderPage.clipPathsGlyphs': () => renderedUntil(inputs.clipPathsGlyphsSource, 'clip-paths'),
    'renderPage.clipPathsNode': () => renderedUntil(inputs.clipPathsNodeSource, 'clip-paths'),
    'renderPage.clipFontNameFilling': () => rendered(inputs.clipFontNameFillingSource, clipFontOptions),
    'renderPage.clipFontNamePast': () => renderedUntil(inputs.clipFontNamePastSource, 'clip-paths', clipFontOptions),
    'renderPage.clipFontStrings100': () => rendered(inputs.clipFontStrings100Source, clipFontStringsOptions),
    'renderPage.clipFontStrings101': () => renderedUntil(inputs.clipFontStrings101Source, 'clip-paths', clipFontStringsOptions),
    'renderPage.stroke': () => rendered(inputs.strokeSource),
    'renderPage.roundJoinedStroke': () => rendered(inputs.roundJoinedStrokeSource),
    'renderPage.farRoundJoin': () => rendered(inputs.farRoundJoinSource),
    'renderPage.dashedStroke': () => rendered(inputs.dashedStrokeSource),
    'renderPage.thinStroke': () => rendered(inputs.thinStrokeSource),
    'renderPage.unevenThinStroke': () => rendered(inputs.unevenThinStrokeSource),
    'renderPage.tightCurveStroke': () => rendered(inputs.tightCurveStrokeSource),
    'renderPage.curveStroke': () => rendered(inputs.curveStrokeSource),
    'renderPage.segmentLimit': () => rendered(inputs.segmentLimitSource),
    'renderPage.flateRgbImage': () => drawn(inputs.flateRgbImageSource),
    'renderPage.reducedGrayImage': () => drawn(inputs.reducedGrayImageSource),
    'renderPage.reducedGrayImageBytes': () => drawnImageBytes(inputs.reducedGrayImageSource),
    'renderPage.reducedRowImage': () => drawn(inputs.reducedRowImageSource, { maxRenderBytes: 3004 }),
    'renderPage.oneBitImage': () => drawn(inputs.oneBitImageSource),
    'renderPage.predictorImage': () => drawn(inputs.predictorImageSource),
    'renderPage.tiffPredictorImage': () => drawn(inputs.tiffPredictorImageSource),
    // The image whose predictor row is longer than its row is drawn as the placeholder.
    'renderPage.predictorRowShapes': () =>
      charged(inputs.predictorRowShapesSource, document => {
        const { warnings } = renderPage(document, 0, { size: PPI_72 });
        expect(warnings.map(({ kind, reason }) => [kind, reason])).toStrictEqual([['image-over-limit', 'predictor-row-bytes']]);
      }),
    'renderPage.longPredictorRow': () => drawn(inputs.predictorRowShapesSource, { predictorRows: 'any' }),
    'renderPage.cmykImage': () => drawn(inputs.cmykImageSource),
    'renderPage.jpegScans': () => drawn(inputs.jpegScansSource),
    'renderPage.jpegScansImageBytes': () => drawnImageBytes(inputs.jpegScansSource),
    'renderPage.chainedJpeg': () => drawn(inputs.chainedJpegSource),
    'renderPage.chainedJpegImageBytes': () => drawnImageBytes(inputs.chainedJpegSource),
    'renderPage.hexImage': () => drawn(inputs.hexImageSource),
    'renderPage.hexImageBytes': () => drawnImageBytes(inputs.hexImageSource),
    'renderPage.streamedImage': () => drawn(inputs.streamedImageSource),
    'renderPage.softMask': () => drawn(inputs.softMaskSource),
    'renderPage.softMaskImageBytes': () => drawnImageBytes(inputs.softMaskSource),
    'renderPage.smallSoftMask': () => drawn(inputs.smallSoftMaskSource),
    'renderPage.damagedSoftMask': () => rendered(inputs.damagedSoftMaskSource),
    'renderPage.damagedImageSoftMask': () => rendered(inputs.damagedImageSoftMaskSource),
    'renderPage.undecodableSoftMask': () => rendered(inputs.undecodableSoftMaskSource),
    'renderPage.rgbSoftMask': () => rendered(inputs.rgbSoftMaskSource),
    'renderPage.rgbSoftMaskEntries': () => rendered(inputs.rgbSoftMaskEntriesSource),
    'renderPage.d1ColourImage': () => rendered(inputs.d1ColourImageSource),
    'renderPage.cutJpeg': () => rendered(inputs.cutJpegSource),
    'renderPage.cutProgressiveJpeg': () => rendered(inputs.cutProgressiveJpegSource),
    'renderPage.colorTransformJpeg': () => rendered(inputs.colorTransformJpegSource),
    'renderPage.reducedSubsampledJpeg': () => drawn(inputs.reducedSubsampledJpegSource),
    'renderPage.eighthJpegSoftMask': () => drawn(inputs.eighthJpegSoftMaskSource),
    'renderPage.fullJpegSoftMask': () => drawn(inputs.fullJpegSoftMaskSource),
    'renderPage.parentChain': () => drawn(inputs.parentChainSource, { annotations: 'printable' }),
    'renderPage.parentCycle': () => rendered(inputs.parentCycleSource, { annotations: 'printable' }),
    'renderPage.appearanceStates': () => rendered(inputs.appearanceStatesSource),
    'renderPage.keptParents': () => drawn(inputs.keptParentsSource, { annotations: 'printable' }),
    'renderPage.offPageImageArrays': () => drawn(inputs.offPageImageArraysSource),
    'renderPage.offPageImage': () => drawn(inputs.offPageImageSource),
    'renderPage.matteJpeg': () => drawn(inputs.matteJpegSource),
    'renderPage.clippedImageRows': () => drawn(inputs.clippedImageRowsSource),
    'renderPage.reducedOneBitImage': () => drawn(inputs.reducedOneBitImageSource),
    'renderPage.reducedIndexedImage': () => drawn(inputs.reducedIndexedImageSource),
    'renderPage.stencilImage': () => drawn(inputs.stencilImageSource),
    'renderPage.twiceDrawnImage': () => drawn(inputs.twiceDrawnImageSource),
    'renderPage.twiceDrawnImageBytes': () => drawnImageBytes(inputs.twiceDrawnImageSource),
    'renderPage.colourKeyImage': () => drawn(inputs.colourKeyImageSource),
    'renderPage.deviceNImage': () => drawn(inputs.deviceNImageSource),
    'renderPage.largeRowCache': () => drawn(inputs.largeRowCacheSource),
    'renderPage.damagedHexImage': () => rendered(inputs.damagedHexImageSource),
    'renderPage.damagedFlateImage': () => rendered(inputs.damagedFlateImageSource),
    'renderPage.repeatedGlyph': () => rendered(inputs.repeatedGlyphSource),
    'renderPage.textClipGlyphs': () => rendered(inputs.textClipGlyphsSource),
    'renderPage.textClipMask': () => rendered(inputs.textClipMaskSource),
    'renderPage.textClipApproximated': () => rendered(inputs.textClipApproximatedSource),
    'renderPage.failedShadingFunction': () => rendered(inputs.failedShadingFunctionSource),
    'renderPage.refusedShadingBuild': () => rendered(inputs.refusedShadingBuildSource),
    'renderPage.clippedFillLimit': () => rendered(inputs.clippedFillLimitSource),
    'renderPage.clippedKnockout': () => rendered(inputs.clippedKnockoutSource),
    'renderPage.shadingFunctionArray': () => rendered(inputs.shadingFunctionArraySource),
    'renderPage.sharedFontProgram': () => rendered(inputs.sharedFontProgramSource),
    'renderPage.evictedFontProgram': () => rendered(inputs.evictedFontProgramSource, { maxFontBytes: EVICTED_ROOM }),
    'renderPage.evictedClipProgram': () =>
      rendered(inputs.evictedClipProgramSource, {
        maxFontBytes: EVICTED_CLIP_ROOM,
        fontProvider: () => inputs.evictedClipProvided,
      }),
    'renderPage.forwardedWarnings': () => rendered(inputs.forwardedWarningsSource),
    'renderPage.unreadableContentsItem': () => rendered(inputs.unreadableContentsItemSource),
    'renderPage.keptFontEntries': () => rendered(inputs.keptFontEntriesSource),
    'renderPage.longFilterName': () => rendered(inputs.longFilterNameSource),
    'renderPage.rowCacheMisses': () => drawn(inputs.rowCacheMissesSource),
    'renderPage.nonNumberDecode': () => rendered(inputs.nonNumberDecodeSource),
    'renderPage.nonNameFilter': () => rendered(inputs.nonNameFilterSource),
    'renderPage.nullDecodeParms': () => drawn(inputs.nullDecodeParmsSource),
    'renderPage.uncoveredImage': () => drawn(inputs.uncoveredImageSource),
    'renderPage.tintTransformBuilds': () => rendered(inputs.tintTransformBuildsSource),
    'renderPage.groupBuffer': () => drawn(inputs.groupBufferSource),
    'renderPage.blendPaint': () => drawn(inputs.blendPaintSource),
    'renderPage.blendGroup': () => drawn(inputs.blendGroupSource),
    'renderPage.isolatedGroup': () => drawn(inputs.isolatedGroupSource),
    'renderPage.nonIsolatedBackdrop': () => drawn(inputs.nonIsolatedBackdropSource),
    'renderPage.blendedBackdropGroup': () => drawn(inputs.blendedBackdropGroupSource),
    'renderPage.maskedGroup': () => drawn(inputs.maskedGroupSource),
    'renderPage.alphaMask': () => drawn(inputs.alphaMaskSource),
    'renderPage.printUsageApplication': () => drawn(inputs.printUsageApplicationSource, { optionalContent: 'print' }),
    'renderPage.optionalContentSelection': () => drawn(inputs.printUsageApplicationSource, { optionalContent: { on: [pdfReference(13, 0)] } }),
    'renderPage.maskedKnockout': () => drawn(inputs.maskedKnockoutSource),
    'renderPage.emptyMask': () => drawn(inputs.emptyMaskSource),
    'renderPage.luminosityMask': () => drawn(inputs.luminosityMaskSource),
    'renderPage.iccLuminosityMask': () => drawn(inputs.iccLuminosityMaskSource),
    'renderPage.transferFunction': () => drawn(inputs.transferFunctionSource),
    'renderPage.failedTransfer': () => rendered(inputs.failedTransferSource),
    'renderPage.stackLimitTransfer': () => rendered(inputs.stackLimitTransferSource),
    'renderPage.directTransfer': () => drawn(inputs.directTransferSource),
    'renderPage.keptFailedTransfer': () => rendered(inputs.keptFailedTransferSource),
    'renderPage.directTransferPastBytes': () => rendered(inputs.directTransferPastBytesSource),
    'renderPage.transferPastBytes': () => rendered(inputs.transferPastBytesSource),
    'renderPage.directTransferPastBuild': () => rendered(inputs.directTransferPastBuildSource),
    'renderPage.lostMask': () => rendered(inputs.lostMaskSource, { maxRenderBytes: 2000 }),
    'renderPage.emptyGroup': () => drawn(inputs.emptyGroupSource),
    'renderPage.stitchedTransfer': () => drawn(inputs.stitchedTransferSource),
    'renderPage.filteredTransfer': () => drawn(inputs.filteredTransferSource),
    'renderPage.refusedDirectTransfer': () => rendered(inputs.refusedDirectTransferSource),
    'renderPage.defaultGrayMask': () => drawn(inputs.defaultGrayMaskSource),
    'renderPage.d1MaskUnion': () => drawn(inputs.d1MaskUnionSource),
    'renderPage.maskPageSide': () => drawn(inputs.maskPageSideSource),
    'renderPage.maskImageOffPage': () => drawn(inputs.maskImageOffPageSource),
    'renderPage.maskImageInBuffer': () => drawn(inputs.maskImageInBufferSource),
    'renderPage.maskThinRow': () => drawn(inputs.maskThinRowSource),
    'renderPage.maskKnockoutSide': () => drawn(inputs.maskKnockoutSideSource),
    'renderPage.textClipReadAgain': () => drawn(inputs.textClipReadAgainSource, { keptStateScaleBytes: 262_144, maxRenderBytes: 211_396 }),
    'renderPage.longNameTextClip': () => drawn(inputs.longNameTextClipSource),
    'renderPage.malformedCopyright': () => drawn(inputs.malformedCopyrightSource),
    'renderPage.sharedProfile': () => drawn(inputs.sharedProfileSource, { keptStateScaleBytes: 16_000 }),
    // The page of heldTintSource drawn into 2 by 2 pixels under a maxHeldBytes of 59,681, one short of the 208 bytes renderPage holds before the tint transform with no parsed object kept and the 59,474 its decoder's buffer of 32,768 bytes beside the 16,384 it replaces counts at the colour resolver's 1.21 times: refused growing that buffer, charged the 16,384 bytes it wrote.
    'renderPage.heldTintRefusal': () =>
      heldRefusalCharge(
        inputs.heldTintSource,
        document => renderPage(document, 0, { size: { kind: 'fit', width: 2, height: 2 }, maxHeldBytes: 59_681 }),
        'The tint transform must pass maxHeldBytes.',
      ),
    'renderPage.untrackedForms': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.untrackedFormsSource, { parsedObjectCacheBytes: 0 });
        return {
          documents: [document],
          call: () => {
            renderPage(document, 0, { size: PPI_72, keptStateScaleBytes: 8192 });
          },
        };
      }),
    'renderPage.profileGroups': () => drawn(inputs.profileGroupsSource),
    'renderPage.reparsedColorant': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.reparsedColorantSource, { parsedObjectCacheBytes: 65_536 });
        return {
          documents: [document],
          call: () => {
            expect(renderPage(document, 0, { size: PPI_72, keptStateScaleBytes: 16_000 }).warnings, 'The page must be drawn without a warning.').toStrictEqual(
              [],
            );
          },
        };
      }),
    'renderPage.parentFieldEdit': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.parentFieldEditSource);
        const sig = new PdfDictionaryEntries([
          [pdfName('FT').bytes, pdfName('Sig')],
          [pdfName('T').bytes, pdfString(Uint8Array.of(0x70))],
        ]);
        return {
          documents: [document],
          call: () => {
            renderPage(document, 0, {
              size: PPI_72,
              annotations: 'printable',
              fontProvider: () => {
                document.set(pdfReference(50, 0), pdfDictionary(sig));
                return undefined;
              },
            });
          },
        };
      }),
    // The provider sets font 10 to font 12 at its first call, so that font 10 selected again asks it again, for Baz; the call keeps the program of the first answer, which is the same Uint8Array, so its length is charged once.
    'renderPage.providerAskedAgain': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.providerAskedAgainSource);
        return {
          documents: [document],
          call: () => {
            const asked: Array<string | undefined> = [];
            renderPage(document, 0, {
              size: PPI_72,
              fontProvider: ({ name }) => {
                asked.push(name);
                document.set(pdfReference(10, 0), document.get(pdfReference(12, 0)));
                return inputs.trueTypeProgram;
              },
            });
            expect(asked, 'The provider must be asked for Foo and then for Baz.').toStrictEqual(['Foo', 'Baz']);
          },
        };
      }),
    // The provider sets descriptor 11 to descriptor 12 at its first call, so that the second glyph, after the edit, is drawn from the program it gave for the selection and the program the descriptor now embeds is not read.
    'renderPage.providerEmbedsProgram': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.providerEmbedsProgramSource);
        return {
          documents: [document],
          call: () => {
            let asked = 0;
            renderPage(document, 0, {
              size: PPI_72,
              fontProvider: () => {
                asked++;
                document.set(pdfReference(11, 0), document.get(pdfReference(12, 0)));
                return inputs.trueTypeProgram;
              },
            });
            expect(asked, 'The provider must be asked once.').toBe(1);
          },
        };
      }),
    'renderPage.defaultSpaceNameForms': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.defaultSpaceNameFormsSource, { parsedObjectCacheBytes: 0 });
        return {
          documents: [document],
          call: () => {
            expect(renderPage(document, 0, { size: PPI_72 }).warnings, 'The page must be drawn without a warning.').toStrictEqual([]);
          },
        };
      }),
    'renderPage.cachedSpaceDepth': () => renderedUntil(inputs.cachedSpaceDepthSource, 'color-space-depth'),
    'renderPage.keptProfileIndexed': () =>
      drawn(inputs.keptProfileIndexedSource, { size: { kind: 'resolution', pixelsPerInch: 1 }, keptStateScaleBytes: 655_360 }),
    'renderPage.keptAfterBuildDrop': () =>
      drawn(inputs.keptAfterBuildDropSource, { size: { kind: 'resolution', pixelsPerInch: 1 }, keptStateScaleBytes: 262_144 }),
    'renderPage.keptOverDroppedBase': () =>
      drawn(inputs.keptOverDroppedBaseSource, { size: { kind: 'resolution', pixelsPerInch: 1 }, keptStateScaleBytes: 393_216 }),
    'renderPage.tintBuildRoutes': () => rendered(inputs.tintBuildRoutesSource),
    'renderPage.refusedReparsed': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.refusedReparsedSource, { parsedObjectCacheBytes: 64 });
        return {
          documents: [document],
          call: () => {
            expect(renderPage(document, 0, { size: PPI_72, keptStateScaleBytes: 524_288 }).warnings.map(warning => warning.reason)).toStrictEqual([
              'color-space-bytes',
            ]);
          },
        };
      }),
    'renderPage.refusedReparsedShading': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.refusedReparsedShadingSource, { parsedObjectCacheBytes: 0 });
        return { documents: [document], call: () => renderPage(document, 0, { size: PPI_72, keptStateScaleBytes: 524_288 }) };
      }),
    'renderPage.operatorArrays': () => rendered(inputs.operatorArraysSource),
    'renderPage.overriddenMove': () => rendered(inputs.overriddenMoveSource),
    'renderPage.keptGraphicsStates': () =>
      chargedOn(() => {
        const document = loadDocument(inputs.keptGraphicsStatesSource, { parsedObjectCacheBytes: 0 });
        return { documents: [document], call: () => renderPage(document, 0, { size: PPI_72 }) };
      }),
  } satisfies Record<string, () => number>;
  return new Map(Object.entries(charges));
};
const metadataDate = pdfDate({ year: 2026, month: 1, day: 2, hour: 3, minute: 4, second: 5, offset: 'Z' });

const measurements = chargeMeasurements();

it('measures each pinned charge', () => {
  expect([...measurements.keys()].toSorted(), 'Record the charge of each measurement and remove the charges no measurement makes.').toStrictEqual(
    Object.keys(expectedCharges).toSorted(),
  );
});

it.for(Object.entries(expectedCharges).map(([key, charge]) => ({ key, charge })))(
  'pins the processed bytes of $key',
  { timeout: 60_000 },
  ({ key, charge }) => {
    expect(measurements.get(key)?.(), 'Raise CHARGE_REVISION and record the new charges when a change to charges is intended.').toBe(charge);
  },
);

// The pins stay measured by bisection, so that what a load reports cannot move them.
it.for([...loads].map(([key, [input, options]]) => ({ key, input, options, charge: new Map(Object.entries(expectedCharges)).get(key) })))(
  'reports the pinned processed bytes of $key as what the load spent',
  ({ input, options, charge }) => {
    expect(loadDocument(input, options).loadSpent).toStrictEqual({ processedBytes: charge, sourceReadBytes: 0 });
  },
);

it('pins the processed bytes of a walk at and past the tracked form count', async () => {
  const input = Uint8Array.from(keptFormCountPage(true));
  assert.strictEqual(
    await sha256(input),
    '0c7a31b33e3132f1bb1c4406cc228b16274cb26f7b7f7098de3b6d9ba2cad245',
    'An input fixture changed. Record its new hash and any resulting charges at the same CHARGE_REVISION.',
  );
  assert.strictEqual(chargedFormWalk(input, { maxObjectValues: 200_000 }), expectedFormCountCharge, revisionMessage);
}, 180_000);
