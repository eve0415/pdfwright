# Third-party notices

`@pdfwright/core` includes the following third-party code and data, each under the licence shown with it.

## fdlibm mathematics

`src/number/ieeeMath.ts` adapts `s_cbrt.c` and `e_pow.c`, and `src/number/deterministicMath.ts` adapts `e_log.c`, `k_sin.c`, `k_cos.c` and `s_atan.c`, all from <https://www.netlib.org/fdlibm/>. Their notices follow, the first from every file but `e_pow.c` and the second from `e_pow.c`.

```text
 * ====================================================
 * Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.
 *
 * Developed at SunSoft, a Sun Microsystems, Inc. business.
 * Permission to use, copy, modify, and distribute this
 * software is freely granted, provided that this notice
 * is preserved.
 * ====================================================
```

```text
 * ====================================================
 * Copyright (C) 2004 by Sun Microsystems, Inc. All rights reserved.
 *
 * Permission to use, copy, modify, and distribute this
 * software is freely granted, provided that this notice
 * is preserved.
 * ====================================================
```

## Adobe Glyph List

- Source: <https://github.com/adobe-type-tools/agl-aglfn> at commit `4036a9ca80a62f64f9de4f7321a9a045ad0ecfd6`, the files `glyphlist.txt` (sha256 `a3b2f61ced9f3644cc0d4ecde5c59df34ca286c689d9484a43a710a81c466789`) and `zapfdingbats.txt` (sha256 `f6394e3cb8a447e84a1dad75d4baaf2aa7f45dc104faf369f4720e1a774ef2dc`).
- Use: the glyph-name to Unicode mapping of simple fonts, generated into `src/font/encoding/adobeGlyphList.ts` by `scripts/generateGlyphList.ts`, which keeps every data line and drops the comment lines.
- Copyright: "Copyright 2002-2019 Adobe (http://www.adobe.com/).", as the header of both files states.
- Licence: BSD 3-Clause License, the text of `LICENSE.md` at the same commit (sha256 `58147d341e7a34aa2196862395a34d2fd95716c41d5ed26efb59ab0e12f92089`):

```text
Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

Redistributions of source code must retain the above copyright notice,
this list of conditions and the following disclaimer.

Redistributions in binary form must reproduce the above copyright
notice, this list of conditions and the following disclaimer in the
documentation and/or other materials provided with the distribution.

Neither the name of Adobe nor the names of its contributors may be
used to endorse or promote products derived from this software without
specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## Adobe Core 14 font metrics

- Source: `Core14_AFMs.zip` from <https://web.archive.org/web/2005id_/http://partners.adobe.com/public/developer/en/pdf/Core14_AFMs.zip> (sha256 `8c892c3c49553cfd2d2a27c4495b4bb12e2875115be7fd127ed3876df19d8654`), holding the 14 AFM files of the standard 14 fonts and `MustRead.html`.
- Use: the widths of standard 14 fonts that a PDF file gives without a Widths array, and their FontBBox, generated into `src/font/core14Metrics.ts` by `scripts/generateCore14Metrics.ts`.
- Modification: the generated file is a modification of the AFM files; each font's character widths (the WX and N values of its character metrics) and its FontBBox were extracted and reformatted, and nothing else of the AFM files is kept. The generated file and the module built from it state this at their top.
- Copyright notices: the Comment Copyright and Notice lines of each AFM file, as they stand in the files:

```text
Courier.afm: Comment Copyright (c) 1989, 1990, 1991, 1992, 1993, 1997 Adobe Systems Incorporated.  All Rights Reserved.
Courier.afm: Notice Copyright (c) 1989, 1990, 1991, 1992, 1993, 1997 Adobe Systems Incorporated.  All Rights Reserved.
Courier-Bold.afm: Comment Copyright (c) 1989, 1990, 1991, 1993, 1997 Adobe Systems Incorporated.  All Rights Reserved.
Courier-Bold.afm: Notice Copyright (c) 1989, 1990, 1991, 1993, 1997 Adobe Systems Incorporated.  All Rights Reserved.
Courier-BoldOblique.afm: Comment Copyright (c) 1989, 1990, 1991, 1993, 1997 Adobe Systems Incorporated.  All Rights Reserved.
Courier-BoldOblique.afm: Notice Copyright (c) 1989, 1990, 1991, 1993, 1997 Adobe Systems Incorporated.  All Rights Reserved.
Courier-Oblique.afm: Comment Copyright (c) 1989, 1990, 1991, 1992, 1993, 1997 Adobe Systems Incorporated.  All Rights Reserved.
Courier-Oblique.afm: Notice Copyright (c) 1989, 1990, 1991, 1992, 1993, 1997 Adobe Systems Incorporated.  All Rights Reserved.
Helvetica.afm: Comment Copyright (c) 1985, 1987, 1989, 1990, 1997 Adobe Systems Incorporated.  All Rights Reserved.
Helvetica.afm: Notice Copyright (c) 1985, 1987, 1989, 1990, 1997 Adobe Systems Incorporated.  All Rights Reserved.Helvetica is a trademark of Linotype-Hell AG and/or its subsidiaries.
Helvetica-Bold.afm: Comment Copyright (c) 1985, 1987, 1989, 1990, 1997 Adobe Systems Incorporated.  All Rights Reserved.
Helvetica-Bold.afm: Notice Copyright (c) 1985, 1987, 1989, 1990, 1997 Adobe Systems Incorporated.  All Rights Reserved.Helvetica is a trademark of Linotype-Hell AG and/or its subsidiaries.
Helvetica-BoldOblique.afm: Comment Copyright (c) 1985, 1987, 1989, 1990, 1997 Adobe Systems Incorporated.  All Rights Reserved.
Helvetica-BoldOblique.afm: Notice Copyright (c) 1985, 1987, 1989, 1990, 1997 Adobe Systems Incorporated.  All Rights Reserved.Helvetica is a trademark of Linotype-Hell AG and/or its subsidiaries.
Helvetica-Oblique.afm: Comment Copyright (c) 1985, 1987, 1989, 1990, 1997 Adobe Systems Incorporated.  All Rights Reserved.
Helvetica-Oblique.afm: Notice Copyright (c) 1985, 1987, 1989, 1990, 1997 Adobe Systems Incorporated.  All Rights Reserved.Helvetica is a trademark of Linotype-Hell AG and/or its subsidiaries.
Symbol.afm: Comment Copyright (c) 1985, 1987, 1989, 1990, 1997 Adobe Systems Incorporated. All rights reserved.
Symbol.afm: Notice Copyright (c) 1985, 1987, 1989, 1990, 1997 Adobe Systems Incorporated. All rights reserved.
Times-Bold.afm: Comment Copyright (c) 1985, 1987, 1989, 1990, 1993, 1997 Adobe Systems Incorporated.  All Rights Reserved.
Times-Bold.afm: Notice Copyright (c) 1985, 1987, 1989, 1990, 1993, 1997 Adobe Systems Incorporated.  All Rights Reserved.Times is a trademark of Linotype-Hell AG and/or its subsidiaries.
Times-BoldItalic.afm: Comment Copyright (c) 1985, 1987, 1989, 1990, 1993, 1997 Adobe Systems Incorporated.  All Rights Reserved.
Times-BoldItalic.afm: Notice Copyright (c) 1985, 1987, 1989, 1990, 1993, 1997 Adobe Systems Incorporated.  All Rights Reserved.Times is a trademark of Linotype-Hell AG and/or its subsidiaries.
Times-Italic.afm: Comment Copyright (c) 1985, 1987, 1989, 1990, 1993, 1997 Adobe Systems Incorporated.  All Rights Reserved.
Times-Italic.afm: Notice Copyright (c) 1985, 1987, 1989, 1990, 1993, 1997 Adobe Systems Incorporated.  All Rights Reserved.Times is a trademark of Linotype-Hell AG and/or its subsidiaries.
Times-Roman.afm: Comment Copyright (c) 1985, 1987, 1989, 1990, 1993, 1997 Adobe Systems Incorporated.  All Rights Reserved.
Times-Roman.afm: Notice Copyright (c) 1985, 1987, 1989, 1990, 1993, 1997 Adobe Systems Incorporated.  All Rights Reserved.Times is a trademark of Linotype-Hell AG and/or its subsidiaries.
ZapfDingbats.afm: Comment Copyright (c) 1985, 1987, 1988, 1989, 1997 Adobe Systems Incorporated. All Rights Reserved.
ZapfDingbats.afm: Notice Copyright (c) 1985, 1987, 1988, 1989, 1997 Adobe Systems Incorporated. All Rights Reserved.ITC Zapf Dingbats is a registered trademark of International Typeface Corporation.
```

- Licence: the paragraph of `MustRead.html`, which accompanies the AFM files, unmodified:

```text
This file and the 14 PostScript(R) AFM files it accompanies may be used, copied, and distributed for any purpose and without charge, with or without modification, provided that all copyright notices are retained; that the AFM files are not distributed without this file; that all modifications to this file or any of the AFM files are prominently noted in the modified file(s); and that this paragraph is not modified. Adobe Systems has no responsibility or obligation to support the use of the AFM files.
```

## ICC sRGB profile

- Source: `sRGB2014.icc` from <https://registry.color.org/rgb-registry/profiles/sRGB2014.icc> (sha256 `384b832de3412066743b52a75ee906b6fb9fb8d9e09e936fc2c43223815c6e0a`), retrieved 2026-09-29.
- Use: the built-in sRGB source of `srgbProfileBytes()` and `srgbColorSource()`, embedded unmodified as hexadecimal in `src/color/srgbProfileData.ts` by `scripts/generateSrgbProfile.ts`.
- Copyright: "Copyright International Color Consortium, 2015", as the profile's `cprt` tag states.
- Licence: the terms at <https://registry.color.org/profile-library/#license>:

```text
This profile is made available by the International Color Consortium, and may be copied, distributed, embedded, made, used, and sold without restriction. Altered versions of this profile shall have the original identification and copyright information removed and shall not be misrepresented as the original profile.
```

## ICC CMYK profile for rendering

- Source: `CGATS001Compat-v2-micro.icc` from Compact ICC Profiles, <https://github.com/saucecontrol/Compact-ICC-Profiles/blob/bdd84663061bc4ae95ca70decff54f581e27f702/profiles/CGATS001Compat-v2-micro.icc> (sha256 `73e1ba37d2bad5bab2a964f40a9eed96209666efc067c3322626214bbef234a0`), at commit `bdd84663061bc4ae95ca70decff54f581e27f702`.
- Use: the CMYK profile `@pdfwright/core/render` assumes for DeviceCMYK when a page has no DefaultCMYK and its file has no usable output intent, to convert DeviceCMYK to sRGB when rendering a page; it is an assumption made for rendering only, and no other operation reads it. It is embedded as hexadecimal in `src/render/colour/defaultCmykProfileData.ts` by `scripts/generateDefaultCmykProfile.ts`, which changes two fields of the original: the size of the `desc` tag, cut to the 28 bytes up to the next tag because the declared 95 bytes run into the `cprt` tag, and the profile ID, computed again over the corrected bytes. The 8,464 bytes the library ships have sha256 `8fe9028292d59228f54c0ee79aa68f8faa181bc324c0a205943737f53d55a5c7`.
- Copyright: the profile's `cprt` tag reads "CC0".
- Licence: CC0 1.0 Universal, a public domain dedication, at <https://github.com/saucecontrol/Compact-ICC-Profiles/blob/bdd84663061bc4ae95ca70decff54f581e27f702/license>.

## Unicode character property data

- Source: <https://www.unicode.org/Public/18.0.0/ucd/EquivalentUnifiedIdeograph.txt>, Unicode 18.0.0 (sha256 `c86c80f6a0d1d47c9a5aadfbf1c26f1a732d662d9ccb0ed2d397919ecc47bf72`).
- Use: the CJK radicals and strokes that text comparison reads as their equivalent unified ideographs, generated into `src/inspect/text/equivalentIdeographs.ts` by `scripts/generateEquivalentIdeographs.ts`, which keeps every mapping and drops the comment lines.
- Source: <https://www.unicode.org/Public/18.0.0/ucd/VerticalOrientation.txt>, Unicode 18.0.0 (sha256 `0803e09669d7aa7137de678e55b848bd418c6632694fa1b05f0b40941103c748`).
- Use: the characters whose Vertical_Orientation is Tu or Tr, which text comparison expects to find drawn with vertical alternates, generated into `src/inspect/text/verticalOrientation.ts` by `scripts/generateVerticalOrientation.ts`, which keeps the Tu and Tr lines and drops their comments.
- Source: <https://www.unicode.org/Public/18.0.0/ucd/EastAsianWidth.txt>, Unicode 18.0.0 (sha256 `a0cf29eacd00cfcaec4381c6b7c281685f18dbb4e7ff82b4076ccb342ca839aa`).
- Use: the characters whose East_Asian_Width is F or W, whose glyphs text comparison expects to be one em wide, generated into `src/inspect/text/eastAsianWidth.ts` by `scripts/generateEastAsianWidth.ts`, which keeps the F and W ranges and drops the rest.
- Use: also the characters whose East_Asian_Width is A, F, W or H, which line breaking reads, generated into `src/font/lineBreak/lineBreakProperties.ts` by `scripts/generateLineBreak.ts`, which keeps those ranges and drops the rest.
- Source: <https://www.unicode.org/Public/18.0.0/ucd/UnicodeData.txt>, Unicode 18.0.0 (sha256 `0736451de439ae7baf1425136617da495e09ee5afbe6e394374db7009ea08950`).
- Use: `scripts/generateCombiningClasses.ts` keeps the Mn, Mc and Me code points and the Below and Above canonical combining classes for Mn and Me in `src/font/fontFile/combiningClasses.ts`.
- Source: <https://www.unicode.org/Public/18.0.0/ucd/DerivedCoreProperties.txt>, Unicode 18.0.0 (sha256 `09c928886a178fcafd93c29e4bd59073a058e5a100b716d425cb563ab50f68c9`).
- Use: `scripts/generateCombiningClasses.ts` keeps the Default_Ignorable_Code_Point ranges in `src/font/fontFile/combiningClasses.ts`.
- Use: also the Indic_Conjunct_Break values Linker, Consonant and Extend, which the extended grapheme cluster rules read, generated into `src/font/lineBreak/graphemeBreakProperties.ts` by `scripts/generateGraphemeBreak.ts`, which keeps those ranges and drops the rest.
- Source: <https://www.unicode.org/Public/18.0.0/ucd/DerivedAge.txt>, Unicode 18.0.0 (sha256 `58b04334e3a31f9612694bbc3f6bff4a302b7d424565bca9c47e30aa74f8dbac`).
- Use: `scripts/generateCombiningClasses.ts` keeps the ranges assigned by Unicode 16.0 in `src/font/fontFile/combiningClasses.ts` for canonical composition.
- Source: <https://www.unicode.org/Public/18.0.0/ucd/Scripts.txt>, Unicode 18.0.0 (sha256 `0071fd81b6aeae25f6e8bce8efec3066a6476a91b49bdb2f52dc76e817862a6a`).
- Use: the Unicode Script of each character that vertical text chooses OpenType `vert` substitutions by, generated into `src/font/embed/unicodeScripts.ts` by `scripts/generateUnicodeScripts.ts`, which keeps the Common, Inherited, Latin, Greek, Cyrillic, Han, Hiragana, Katakana, Hangul and Bopomofo ranges and drops the rest.
- Source: <https://www.unicode.org/Public/18.0.0/ucd/LineBreak.txt>, Unicode 18.0.0 (sha256 `ae8cf1970c73f3f1a12d77852df96c4b2b1723ca8b388e36bb5739250c6849de`).
- Use: the Line_Break class of each character that `lineBreaks` reads, generated into `src/font/lineBreak/lineBreakProperties.ts` by `scripts/generateLineBreak.ts`, which resolves AI, SA, SG and XX as UAX #14 LB1 gives in the absence of other criteria, splits QU by General_Category, leaves out AL, the class of every code point it does not list, and drops the comments.
- Source: <https://www.unicode.org/Public/18.0.0/ucd/extracted/DerivedGeneralCategory.txt>, Unicode 18.0.0 (sha256 `d6b151d2d40ee9b1876d26f417980f45ffae47b6055ccf7203cb31f07a030f94`).
- Use: `scripts/generateLineBreak.ts` reads the General_Category values Mn, Mc, Pi, Pf and Cn to resolve and split the Line_Break classes and to find the unassigned Extended_Pictographic code points in `src/font/lineBreak/lineBreakProperties.ts`.
- Source: <https://www.unicode.org/Public/18.0.0/ucd/emoji/emoji-data.txt>, Unicode 18.0.0 (sha256 `80d00f8e616a0ef27fd6b8de3b758c06383b5d917e2977709578e68baf733bf1`).
- Use: `scripts/generateLineBreak.ts` keeps the Extended_Pictographic code points that are unassigned in `src/font/lineBreak/lineBreakProperties.ts`.
- Use: also every Extended_Pictographic code point, which the extended grapheme cluster rules read, generated into `src/font/lineBreak/graphemeBreakProperties.ts` by `scripts/generateGraphemeBreak.ts`, which keeps those ranges and drops the other properties and the comments.
- Source: <https://www.unicode.org/Public/18.0.0/ucd/auxiliary/GraphemeBreakProperty.txt>, Unicode 18.0.0 (sha256 `0839dcb79e4ac639ecd538b1abf7c9d22e3f9dd265b7e182d33627aa4d75b45a`).
- Use: the Grapheme_Cluster_Break value of each character, which the extended grapheme cluster rules (UAX #29) read, generated into `src/font/lineBreak/graphemeBreakProperties.ts` by `scripts/generateGraphemeBreak.ts`, which writes each value as its short alias, joins adjacent ranges of one value and drops the comments.
- Source: <https://www.unicode.org/Public/18.0.0/ucd/auxiliary/GraphemeBreakTest.txt>, Unicode 18.0.0 (sha256 `b0cf047ee94485bbdc846de2b902f5f8a815f6b674f9d04223cddadd91c9df31`).
- Use: the conformance test cases of the extended grapheme cluster rules, generated into `src/font/lineBreak/graphemeBreakTestCases.ts` by `scripts/generateGraphemeBreak.ts`, which keeps each test line without its comment; only the tests read it, and it is not in the published package.
- Source: <https://www.unicode.org/Public/18.0.0/ucd/auxiliary/LineBreakTest.txt>, Unicode 18.0.0 (sha256 `fd9ff9eca411080085b41471bba79ae19d9db2e16924f9770b8509f1affd3f95`).
- Use: the conformance test cases of the Unicode Line Breaking Algorithm, generated into `src/font/lineBreak/lineBreakTestCases.ts` by `scripts/generateLineBreak.ts`, which keeps each test line without its comment; only the tests read it, and it is not in the published package.
- Copyright: "© 2026 Unicode®, Inc.".
- Licence: Unicode License v3, which each file points to through <https://www.unicode.org/terms_of_use.html>, the text of <https://www.unicode.org/license.txt> (sha256 `e7a93b009565cfce55919a381437ac4db883e9da2126fa28b91d12732bc53d96`):

```text
UNICODE LICENSE V3

COPYRIGHT AND PERMISSION NOTICE

Copyright © 1991-2026 Unicode, Inc.

NOTICE TO USER: Carefully read the following legal agreement. BY
DOWNLOADING, INSTALLING, COPYING OR OTHERWISE USING DATA FILES, AND/OR
SOFTWARE, YOU UNEQUIVOCALLY ACCEPT, AND AGREE TO BE BOUND BY, ALL OF THE
TERMS AND CONDITIONS OF THIS AGREEMENT. IF YOU DO NOT AGREE, DO NOT
DOWNLOAD, INSTALL, COPY, DISTRIBUTE OR USE THE DATA FILES OR SOFTWARE.

Permission is hereby granted, free of charge, to any person obtaining a
copy of data files and any associated documentation (the "Data Files") or
software and any associated documentation (the "Software") to deal in the
Data Files or Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, and/or sell
copies of the Data Files or Software, and to permit persons to whom the
Data Files or Software are furnished to do so, provided that either (a)
this copyright and permission notice appear with all copies of the Data
Files or Software, or (b) this copyright and permission notice appear in
associated Documentation.

THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF
THIRD PARTY RIGHTS.

IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS NOTICE
BE LIABLE FOR ANY CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL DAMAGES,
OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,
WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,
ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA
FILES OR SOFTWARE.

Except as contained in this notice, the name of a copyright holder shall
not be used in advertising or otherwise to promote the sale, use or other
dealings in these Data Files or Software without prior written
authorization of the copyright holder.
```
