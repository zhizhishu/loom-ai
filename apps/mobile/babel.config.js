// `babel-preset-expo` is Expo's own dependency; resolving it through `expo` keeps
// the version `expo@58.0.26` pins instead of a second copy in this app.
const preset = require.resolve('babel-preset-expo', {
  paths: [require.resolve('expo/package.json')]
})

module.exports = api => {
  api.cache(true)
  return {
    presets: [preset]
  }
}
