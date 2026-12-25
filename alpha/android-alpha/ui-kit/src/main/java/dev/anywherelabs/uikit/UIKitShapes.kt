package dev.anywherelabs.uikit

import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.unit.Dp
import com.kyant.shapes.Capsule
import com.kyant.shapes.RoundedCornerStyle
import com.kyant.shapes.RoundedRectangle
import com.kyant.shapes.UnevenRoundedRectangle

/**
 * SwiftUI's `Capsule(style: .continuous)`: G2 continuous-curvature capsule whose ends blend smoothly
 * into the straight top & bottom edges without the curvature jump of circular-arc `RoundedCornerShape(50)`.
 */
val ContinuousCapsule: Shape = Capsule(RoundedCornerStyle.Continuous)

/**
 * SwiftUI's `RoundedRectangle(cornerRadius:style: .continuous)`: G2 continuous-curvature rounded rectangle.
 */
fun continuousRect(radius: Dp): Shape = RoundedRectangle(radius, RoundedCornerStyle.Continuous)

/** Per-corner G2 continuous radii (matches curved display corners that may differ top vs bottom). */
fun continuousRect(topStart: Dp, topEnd: Dp, bottomEnd: Dp, bottomStart: Dp): Shape =
    UnevenRoundedRectangle(topStart, topEnd, bottomEnd, bottomStart, RoundedCornerStyle.Continuous)
