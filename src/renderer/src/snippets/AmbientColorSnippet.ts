import BaseSnippet from './BaseSnippet'
import type { ExtendedBackgroundLayer, ExtendedModelLayer } from './stageTiming'

export default class AmbientColorSnippet extends BaseSnippet {
  protected async handleSnippet(): Promise<void> {
    if (this.data.type !== 'AmbientColor') return

    const mode = this.data.data.mode
    const modelLayer = this.app.layerModel as unknown as ExtendedModelLayer | undefined
    modelLayer?.setAmbientColor?.(mode)
    // 背景层同步压暗/调色，避免人物与环境光撕裂
    const backgroundLayer = this.app.layerBackground as unknown as
      | ExtendedBackgroundLayer
      | undefined
    backgroundLayer?.setAmbientColor?.(mode)
  }
}
