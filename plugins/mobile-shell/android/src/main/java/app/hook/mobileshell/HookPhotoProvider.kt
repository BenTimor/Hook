package app.hook.mobileshell

import androidx.core.content.FileProvider

/** Separate provider identity so other plugins cannot merge its private path. */
class HookPhotoProvider : FileProvider()
