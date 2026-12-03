import { API } from '../config/api'

export function getAppVersion(): string {
  const { envVersion, version } = wx.getAccountInfoSync().miniProgram
  return envVersion === 'release' ? version : API.version
}
