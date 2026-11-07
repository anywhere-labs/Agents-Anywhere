/** Fixed product configuration. Empty URLs remain visibly unavailable.
 *
 * Self-hosted builds point every vendor link at an empty string: the UI must
 * never direct users to third-party infrastructure. Distribute installers and
 * documentation through your own channels. */
export const PRODUCT_LINKS: {
  desktopDownloadUrl: string
  landingPageUrl: string
  downloadPageUrl: string
  androidDownloadUrl: string
  iosDownloadUrl: string
  webAppHref: string
} = {
  desktopDownloadUrl: '',
  landingPageUrl: '',
  downloadPageUrl: '',
  androidDownloadUrl: '',
  iosDownloadUrl: '',
  webAppHref: '#/',
}
