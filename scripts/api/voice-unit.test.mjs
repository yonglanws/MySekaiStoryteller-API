import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildStoryModelUnitMap,
  inferVoiceUnitFromPath,
  normalizeVoiceUnit
} from '../../out-host/common/tts/voiceUnit.js'

test('normalizeVoiceUnit accepts unit labels and aliases', () => {
  assert.equal(normalizeVoiceUnit('ln'), 'ln')
  assert.equal(normalizeVoiceUnit('Leo/need'), 'ln')
  assert.equal(normalizeVoiceUnit('MORE MORE JUMP!'), 'mmj')
  assert.equal(normalizeVoiceUnit('Vivid BAD SQUAD'), 'vbs')
  assert.equal(normalizeVoiceUnit('Wonderlands×Showtime'), 'wxs')
  assert.equal(normalizeVoiceUnit('25时，Nightcord de.'), 'n25')
  assert.equal(normalizeVoiceUnit('unknown'), undefined)
})

test('inferVoiceUnitFromPath reads unit outfits and human cast paths', () => {
  assert.equal(
    inferVoiceUnitFromPath('cloud/21miku_band/21miku_band_3.0_f_t01/a.model3.json'),
    'ln'
  )
  assert.equal(
    inferVoiceUnitFromPath('cloud/v2_21miku_idol/v2_21miku_idol_t01/a.model3.json'),
    'mmj'
  )
  assert.equal(inferVoiceUnitFromPath('cloud/21miku_street/21miku_street_t01/a.model3.json'), 'vbs')
  assert.equal(
    inferVoiceUnitFromPath('cloud/v2_21miku_wonder/v2_21miku_wonder_t01/a.model3.json'),
    'wxs'
  )
  assert.equal(
    inferVoiceUnitFromPath('cloud/v2_21miku_night/v2_21miku_night_t01/a.model3.json'),
    'n25'
  )
  assert.equal(
    inferVoiceUnitFromPath('cloud/17kanade_normal/17kanade_normal_3.1_f_t02/a.model3.json'),
    'n25'
  )
  assert.equal(
    inferVoiceUnitFromPath('cloud/sub_mafuyumother/sub_mafuyumother_t05/a.model3.json'),
    'n25'
  )
  assert.equal(inferVoiceUnitFromPath('cloud/sub_nagi/sub_nagi_t03/a.model3.json'), 'vbs')
  assert.equal(
    inferVoiceUnitFromPath('cloud/21miku_normal/21miku_normal_3.0_f_t06/a.model3.json'),
    undefined
  )
})

test('buildStoryModelUnitMap fills generic virtual singer models from the story cast majority', () => {
  const map = buildStoryModelUnitMap([
    { id: 1, model: 'cloud/17kanade_normal/17kanade_normal_3.1_f_t02/a.model3.json' },
    { id: 2, model: 'cloud/19ena_normal/19ena_normal_3.0_f_t06/a.model3.json' },
    { id: 3, model: 'cloud/20mizuki_normal/20mizuki_normal_3.0_t04/a.model3.json' },
    { id: 4, model: 'cloud/21miku_normal/21miku_normal_3.0_f_t06/a.model3.json' },
    { id: 5, model: 'cloud/22rin_normal/22rin_normal_3.0_f_t04/a.model3.json' }
  ])
  assert.equal(map.get(1), 'n25')
  assert.equal(map.get(4), 'n25')
  assert.equal(map.get(5), 'n25')
})

test('buildStoryModelUnitMap prefers each virtual singer model own outfit unit', () => {
  const map = buildStoryModelUnitMap([
    { id: 1, model: 'cloud/14emu_normal/14emu_normal_3.0_f_t08/a.model3.json' },
    { id: 2, model: 'cloud/21miku_band/21miku_band_3.0_f_t01/a.model3.json' },
    { id: 3, model: 'cloud/21miku_normal/21miku_normal_3.0_f_t06/a.model3.json' },
    { id: 4, model: 'cloud/15nene_normal/15nene_normal_3.0_f_t04/a.model3.json' }
  ])
  assert.equal(map.get(2), 'ln')
  assert.equal(map.get(3), 'wxs')
})
