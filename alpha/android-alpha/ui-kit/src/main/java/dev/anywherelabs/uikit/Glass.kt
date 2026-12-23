package dev.anywherelabs.uikit

import android.graphics.BlurMaskFilter
import android.graphics.RuntimeShader
import android.os.Build
import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.PressInteraction
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.CornerBasedShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.ClipOp
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.ShaderBrush
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.addOutline
import androidx.compose.ui.graphics.asAndroidPath
import androidx.compose.ui.graphics.asComposeRenderEffect
import androidx.compose.ui.graphics.drawscope.ContentDrawScope
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.layer.GraphicsLayer
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.node.CompositionLocalConsumerModifierNode
import androidx.compose.ui.node.DrawModifierNode
import androidx.compose.ui.node.GlobalPositionAwareModifierNode
import androidx.compose.ui.node.ModifierNodeElement
import androidx.compose.ui.node.currentValueOf
import androidx.compose.ui.node.invalidateDraw
import androidx.compose.ui.node.requireDensity
import androidx.compose.ui.node.requireGraphicsContext
import androidx.compose.ui.platform.InspectorInfo
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlin.math.abs
import kotlin.math.ceil

/**
 * Semantic Liquid Glass surface roles (v2 — replaces legacy `GlassKind` + `OnGlass`):
 * - [Regular]: Floating toolbar buttons, capsules, composer, approval cards, floating banners.
 * - [Prominent]: High-contrast monochrome primary CTA capsule (0 FBOs, 0 Stencil).
 * - [Subtle]: Secondary buttons nested inside a glass card (replaces `OnGlass` double-capture: 0 FBOs).
 * - [Sheet]: Floating modal alerts & menus (honors `LocalGlassSheetEnabled`, defaults to 0-FBO Static).
 */
enum class GlassStyle {
    Regular,
    Prominent,
    Subtle,
    Sheet,
}

/**
 * Unified `:ui-kit` v2 Liquid Glass modifier built as a pure `Modifier.Node` (zero `@Composable`
 * wrapper overhead, zero recompositions during press animations):
 *
 * - **Path A (Live, inside `GlassStage(BackdropPolicy.Live)` + `GlassMode.Blur` + API 33+)**:
 *   1 single `opticalLayer` per node reading the stage's [SharedBackdropPyramid] at stage-local
 *   `posInStage` (0 invalidation on whole-stage slides) + single-pass `FUSED_GLASS_AGSL` (refraction,
 *   text softening, vibrancy/tone, Light inner bevel, AND 1.0× polar specular/hairline rim in ONE pass).
 *   Transient press feedback (`pressProgress`, `pressPosition`) paints strictly in the foreground Draw
 *   phase — **0 recompositions, 0 pyramid rebuilds, 0 `opticalLayer` re-records**.
 * - **Path B (0-FBO Static / Prominent / Subtle / API 29-30 / Off)**:
 *   Zero offscreen `GraphicsLayer`s, zero `ClipOp.Difference` stencil punch-outs.
 */
fun Modifier.glass(
    shape: Shape,
    style: GlassStyle = GlassStyle.Regular,
    pressProgress: (() -> Float)? = null,
    pressPosition: (() -> Offset)? = null,
    fillOverride: Color? = null,
): Modifier = this then GlassElement(
    shape = shape,
    style = style,
    pressProgress = pressProgress,
    pressPosition = pressPosition,
    fillOverride = fillOverride,
)

private data class GlassElement(
    val shape: Shape,
    val style: GlassStyle,
    val pressProgress: (() -> Float)?,
    val pressPosition: (() -> Offset)?,
    val fillOverride: Color?,
) : ModifierNodeElement<GlassNode>() {
    override fun create(): GlassNode = GlassNode(
        shape = shape,
        style = style,
        pressProgress = pressProgress,
        pressPosition = pressPosition,
        fillOverride = fillOverride,
    )

    override fun update(node: GlassNode) {
        node.update(shape, style, pressProgress, pressPosition, fillOverride)
    }

    override fun InspectorInfo.inspectableProperties() {
        name = "glass"
        properties["style"] = style
    }
}

private class GlassNode(
    private var shape: Shape,
    private var style: GlassStyle,
    private var pressProgress: (() -> Float)?,
    private var pressPosition: (() -> Offset)?,
    private var fillOverride: Color?,
) : Modifier.Node(),
    DrawModifierNode,
    GlobalPositionAwareModifierNode,
    CompositionLocalConsumerModifierNode,
    BackdropDrawObserver {

    private var registeredSurface: BackdropSurface? = null
    private var regionHandle: BackdropRegionHandle? = null
    private var nodeCoords: LayoutCoordinates? = null
    private var posInStage: Offset = Offset.Zero

    // Path A (Live) resources — allocated lazily ONLY when entering Live path, released on detach/fallback.
    private var opticalLayer: GraphicsLayer? = null
    private var fusedShader: RuntimeShader? = null
    private var cachedFusedPlan: IOSLiquidGlass.FusedGlassPlan? = null
    private var controlSnapshot = BackdropDirtyTracker.ControlSnapshot()

    // Path B (0-FBO Static / Prominent) analytical rim shader caches
    private var rimCombinedShader: RuntimeShader? = null
    private var rimCombinedBrush: ShaderBrush? = null
    private var rimSpecShader: RuntimeShader? = null
    private var rimSpecBrush: ShaderBrush? = null
    private var rimHairShader: RuntimeShader? = null
    private var rimHairBrush: ShaderBrush? = null

    // Shared geometry caches (outline Path, corner radii, shadow BlurMaskFilter paint)
    private val shadowCache = ShadowPathCache()
    private val shadowPaint = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
        style = android.graphics.Paint.Style.FILL
    }
    private val lightOuterContourPaint = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
        style = android.graphics.Paint.Style.STROKE
        color = 0x18000000
    }
    private var cachedOutlineW = -1f
    private var cachedOutlineH = -1f
    private var cachedOutlineDensity = -1f
    private var cachedOutlineShape: Shape? = null
    private var cachedOutlineDir: LayoutDirection? = null
    private var cachedOutlinePath: Path? = null

    fun update(
        newShape: Shape,
        newStyle: GlassStyle,
        newPressProgress: (() -> Float)?,
        newPressPosition: (() -> Offset)?,
        newFillOverride: Color?,
    ) {
        val changed = shape != newShape ||
            style != newStyle ||
            pressProgress !== newPressProgress ||
            pressPosition !== newPressPosition ||
            fillOverride != newFillOverride
        shape = newShape
        style = newStyle
        pressProgress = newPressProgress
        pressPosition = newPressPosition
        fillOverride = newFillOverride
        if (changed) invalidateDraw()
    }

    override fun onBackdropInvalidated() {
        if (isAttached) invalidateDraw()
    }

    override fun onStageCoordsChanged() {
        if (isAttached) syncStagePosition()
    }

    override fun onGloballyPositioned(coordinates: LayoutCoordinates) {
        nodeCoords = if (coordinates.isAttached) coordinates else null
        syncStagePosition()
    }

    private fun wantsLiveNow(): Boolean {
        if (style == GlassStyle.Prominent || style == GlassStyle.Subtle || fillOverride != null) return false
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return false
        if (currentValueOf(LocalGlassMode) != GlassMode.Blur) return false
        if (style == GlassStyle.Sheet && !currentValueOf(LocalGlassSheetEnabled)) return false
        return currentValueOf(LocalGlassStageEnv) != null
    }

    private fun ensureSurfaceBinding(surface: BackdropSurface) {
        if (registeredSurface === surface && regionHandle != null) return
        regionHandle?.release()
        registeredSurface?.removeObserver(this)
        registeredSurface = surface
        surface.addObserver(this)
        regionHandle = surface.regions.register()
    }

    private fun syncStagePosition(explicitDensity: Float? = null) {
        val coords = nodeCoords ?: return
        if (!wantsLiveNow()) {
            regionHandle?.deactivate()
            return
        }
        val surface = currentValueOf(LocalGlassStageEnv)?.surface ?: return
        ensureSurfaceBinding(surface)
        val stageCoords = surface.stageCoords ?: return
        if (!coords.isAttached || !stageCoords.isAttached) return
        // Map the control's center (fixed point of center-pivoted press scaling) into stage space
        // and recover the unscaled top-left layout origin -> 0 opticalLayer re-records & 0 region churn during press!
        val w = coords.size.width.toFloat()
        val h = coords.size.height.toFloat()
        val centerInStage = stageCoords.localPositionOf(coords, Offset(w * 0.5f, h * 0.5f))
        val next = BackdropDirtyTracker.unscaledOriginFromCenter(centerInStage, w, h)
        if (abs(next.x - posInStage.x) >= 0.5f || abs(next.y - posInStage.y) >= 0.5f) {
            posInStage = next
            invalidateDraw()
        }
        val d = explicitDensity ?: requireDensity().density
        regionHandle?.update(
            active = w > 1f && h > 1f,
            leftPx = posInStage.x,
            topPx = posInStage.y,
            rightPx = posInStage.x + w,
            bottomPx = posInStage.y + h,
            padPx = IOSLiquidGlass.TEXT_SOFTEN_PYRAMID_PAD_DP * d,
        )
    }

    private fun releaseLiveLayer() {
        regionHandle?.release()
        regionHandle = null
        registeredSurface?.removeObserver(this)
        registeredSurface = null
        opticalLayer?.let { layer ->
            if (isAttached) requireGraphicsContext().releaseGraphicsLayer(layer)
        }
        opticalLayer = null
        cachedFusedPlan = null
        controlSnapshot = BackdropDirtyTracker.ControlSnapshot()
    }

    override fun onDetach() {
        releaseLiveLayer()
        nodeCoords = null
    }

    private fun obtainOutlinePath(size: Size, layoutDirection: LayoutDirection, density: Density): Path {
        val existing = cachedOutlinePath
        if (existing != null &&
            abs(cachedOutlineW - size.width) < 0.25f &&
            abs(cachedOutlineH - size.height) < 0.25f &&
            abs(cachedOutlineDensity - density.density) < 0.001f &&
            cachedOutlineShape == shape &&
            cachedOutlineDir == layoutDirection
        ) {
            return existing
        }
        val built = Path().apply { addOutline(shape.createOutline(size, layoutDirection, density)) }
        cachedOutlineW = size.width
        cachedOutlineH = size.height
        cachedOutlineDensity = density.density
        cachedOutlineShape = shape
        cachedOutlineDir = layoutDirection
        cachedOutlinePath = built
        return built
    }

    override fun ContentDrawScope.draw() {
        GlassPipelineMetrics.glassNodeDraws.incrementAndGet()
        if (!size.width.isFinite() || !size.height.isFinite() || size.width <= 1f || size.height <= 1f) {
            drawContent()
            return
        }

        val c = currentValueOf(LocalUIKitColors)
        val dark = currentValueOf(LocalDark)
        val glassMode = currentValueOf(LocalGlassMode)
        val frost = currentValueOf(LocalGlassFrost)
        val sheetGlassEnabled = currentValueOf(LocalGlassSheetEnabled)
        val stageEnv = currentValueOf(LocalGlassStageEnv)
        val pPress = (pressProgress?.invoke() ?: 0f).coerceIn(0f, 1f)
        val pPos = pressPosition?.invoke() ?: Offset.Unspecified

        // Path B1: Subtle (0-FBO nested button on glass card — replaces legacy OnGlass double capture).
        if (style == GlassStyle.Subtle) {
            releaseLiveLayer()
            drawSubtle(dark = dark, press = pPress, pressPos = pPos)
            drawContent()
            return
        }

        // Path B2: Prominent (0-FBO solid high-contrast CTA with analytical rim & zero Stencil punch-out).
        if (style == GlassStyle.Prominent) {
            releaseLiveLayer()
            drawProminent(c = c, dark = dark, press = pPress, pressPos = pPos)
            drawContent()
            return
        }

        val isSheet = style == GlassStyle.Sheet
        val wantsLive = glassMode == GlassMode.Blur &&
            stageEnv != null &&
            fillOverride == null &&
            (!isSheet || sheetGlassEnabled) &&
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.S

        if (wantsLive) {
            drawLive(
                stageEnv = stageEnv,
                c = c,
                dark = dark,
                frost = frost,
                isSheet = isSheet,
                press = pPress,
                pressPos = pPos,
            )
            drawContent()
            return
        }

        // Path B3: 0-FBO Static / Off fallback (also default for Sheet when sheetGlass == false).
        releaseLiveLayer()
        drawStatic(
            c = c,
            dark = dark,
            frost = frost,
            glassMode = glassMode,
            isSheet = isSheet,
            press = pPress,
            pressPos = pPos,
        )
        drawContent()
    }

    private fun ContentDrawScope.drawLive(
        stageEnv: GlassStageEnvironment,
        c: UIKitColors,
        dark: Boolean,
        frost: Float,
        isSheet: Boolean,
        press: Float,
        pressPos: Offset,
    ) {
        val surface = stageEnv.surface
        ensureSurfaceBinding(surface)
        syncStagePosition(explicitDensity = density)
        regionHandle?.update(
            active = true,
            leftPx = posInStage.x,
            topPx = posInStage.y,
            rightPx = posInStage.x + size.width,
            bottomPx = posInStage.y + size.height,
            padPx = IOSLiquidGlass.TEXT_SOFTEN_PYRAMID_PAD_DP * density,
        )

        val surfaceState = currentValueOf(LocalSurfaceState)
        val graphicsContext = requireGraphicsContext()
        val pyramidReady = stageEnv.pyramid.ensureUpToDate(
            surface = surface,
            surfaceState = surfaceState,
            dark = dark,
            density = this,
            layoutDirection = layoutDirection,
            graphicsContext = graphicsContext,
        )
        val band = if (pyramidReady) {
            stageEnv.pyramid.findBandFor(
                posInStage.x,
                posInStage.y,
                posInStage.x + size.width,
                posInStage.y + size.height,
            )
        } else {
            null
        }
        val halfLayer = band?.halfLayer
        val wideLayer = band?.wideLayer
        if (!pyramidReady || band == null || halfLayer == null || wideLayer == null) {
            drawStatic(c, dark, frost, GlassMode.Blur, isSheet, press, pressPos)
            return
        }
        val bandOriginX = band.rect.originX
        val bandOriginY = band.rect.originY

        val shadow = IOSLiquidGlass.outerShadow(dark = dark, isSheet = isSheet)
        // Opaque alpha=1.0 fused glass surface covers its own interior completely -> punchOutInterior = false (0 Stencil!).
        drawAnalyticalDropShadow(
            shape = shape,
            radiusPx = shadow.radius.toPx(),
            offsetYPx = shadow.offsetY.toPx(),
            color = shadow.color,
            punchOutInterior = false,
            cache = shadowCache,
            paint = shadowPaint,
        )

        val outlinePath = obtainOutlinePath(size, layoutDirection, this)
        if (!dark) {
            lightOuterContourPaint.strokeWidth = 1.15f * density
            drawIntoCanvas { canvas ->
                canvas.nativeCanvas.drawPath(outlinePath.asAndroidPath(), lightOuterContourPaint)
            }
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val activeEdge = currentValueOf(LocalActiveEdgeBand)
            val edgeActive = activeEdge != null && activeEdge.active && activeEdge.visibilityAlpha > 0.001f
            val edgeRev = if (edgeActive) activeEdge.revision else 0L
            val edgeAlpha = if (edgeActive) activeEdge.visibilityAlpha else 0f

            val surfaceIdentity = System.identityHashCode(surface) xor (System.identityHashCode(band) * 31)
            val bandGen = band.resourceGeneration
            val needReRecord = BackdropDirtyTracker.shouldReRecordControl(
                last = controlSnapshot,
                pyramidVersion = band.version,
                posInStage = posInStage,
                widthPx = size.width,
                heightPx = size.height,
                shape = shape,
                dark = dark,
                frost = frost,
                density = density,
                isSheet = isSheet,
                edgeRevision = edgeRev,
                edgeAlpha = edgeAlpha,
                frozen = surfaceState.isFrozen,
                layoutDirection = layoutDirection,
                surfaceIdentity = surfaceIdentity,
                bandGeneration = bandGen,
                bandOriginX = bandOriginX,
                bandOriginY = bandOriginY,
            )

            // Keep default Auto compositingStrategy: `opt` already has `FUSED_GLASS_AGSL` RenderEffect,
            // so Skia reuses scratch RenderTargets instead of pinning an extra permanent Offscreen FBO
            // per widget (while `SharedBackdropPyramid` keeps the 3 shared pyramid levels pinned Offscreen).
            val opt = opticalLayer ?: graphicsContext.createGraphicsLayer().also { opticalLayer = it }
            if (needReRecord || cachedFusedPlan == null) {
                val shaderParamsChanged = cachedFusedPlan == null ||
                    abs(controlSnapshot.widthPx - size.width) >= 0.5f ||
                    abs(controlSnapshot.heightPx - size.height) >= 0.5f ||
                    controlSnapshot.shape != shape ||
                    controlSnapshot.layoutDirection != layoutDirection ||
                    controlSnapshot.dark != dark ||
                    abs(controlSnapshot.frost - frost) >= 0.001f ||
                    abs(controlSnapshot.density - density) >= 0.001f ||
                    controlSnapshot.isSheet != isSheet

                val plan = if (shaderParamsChanged) {
                    val shader = fusedShader ?: IOSLiquidGlass.newFusedGlassShader().also { fusedShader = it }
                    IOSLiquidGlass.buildFusedGlassPlan(
                        size = size,
                        shape = shape,
                        layoutDirection = layoutDirection,
                        density = this,
                        dark = dark,
                        frost = frost,
                        isSheet = isSheet,
                        fusedShader = shader,
                    ).also {
                        cachedFusedPlan = it
                        opt.renderEffect = it?.fusedEffect?.asComposeRenderEffect()
                    }
                } else {
                    cachedFusedPlan
                }

                if (plan != null) {
                    val atlas = plan.atlas
                    val cx = posInStage.x
                    val cy = posInStage.y
                    val relX = cx - bandOriginX
                    val relY = cy - bandOriginY
                    val stageBg = surface.backgroundColor
                    opt.record(IntSize(atlas.opticalW, atlas.opticalH)) {
                        // Top slot [0..wOpt, 0..hOpt): bilinearly upsampled 1/2 -> 1.0 detail from band-scoped pyramid
                        clipRect(0f, 0f, atlas.wOpt.toFloat(), atlas.hOpt.toFloat()) {
                            drawRect(stageBg, Offset.Zero, Size(atlas.wOpt.toFloat(), atlas.hOpt.toFloat()))
                            translate(-relX, -relY) {
                                scale(2f, 2f, pivot = Offset.Zero) {
                                    drawLayer(halfLayer)
                                }
                            }
                            if (edgeActive) {
                                val dx = activeEdge.edgeLeftInStagePx - cx
                                val dy = activeEdge.edgeTopInStagePx - cy
                                val ew = activeEdge.edgeWidthPx
                                val eh = activeEdge.edgeHeightPx
                                if (dx < atlas.wOpt && dx + ew > 0f && dy < atlas.hOpt && dy + eh > 0f) {
                                    // Match calibrated iOS 27 SoftEdge composite order: Core -> Halo -> Scrim
                                    // so the 30dp wide Halo haze sits above Core (maxAlpha = 1.0) instead of being occluded.
                                    activeEdge.coreLayer?.let { core ->
                                        translate(dx, dy - activeEdge.corePadTopHalfPx / IOSSoftEdge.CORE_SCALE) {
                                            scale(1f / IOSSoftEdge.CORE_SCALE, 1f / IOSSoftEdge.CORE_SCALE, pivot = Offset.Zero) {
                                                drawLayer(core)
                                            }
                                        }
                                    }
                                    activeEdge.haloLayer?.let { halo ->
                                        translate(dx, dy - activeEdge.haloPadTopQuarterPx / IOSSoftEdge.HALO_SCALE) {
                                            scale(1f / IOSSoftEdge.HALO_SCALE, 1f / IOSSoftEdge.HALO_SCALE, pivot = Offset.Zero) {
                                                drawLayer(halo)
                                            }
                                        }
                                    }
                                    activeEdge.scrimBrush?.let { scrim ->
                                        translate(dx, dy) {
                                            drawRect(brush = scrim, topLeft = Offset.Zero, size = Size(ew, eh), alpha = edgeAlpha)
                                        }
                                    }
                                }
                            }
                        }

                        // Bottom slot: 1:1 crop from band-scoped 1/8 wide-blur pyramid
                        val wideTop = atlas.wideOriginY.toFloat()
                        val wideM = atlas.wideMargin.toFloat()
                        clipRect(0f, wideTop, atlas.wideSlotW.toFloat(), wideTop + atlas.wideSlotH.toFloat()) {
                            drawRect(stageBg, Offset(0f, wideTop), Size(atlas.wideSlotW.toFloat(), atlas.wideSlotH.toFloat()))
                            translate(wideM - relX * 0.125f, wideTop + wideM - relY * 0.125f) {
                                drawLayer(wideLayer)
                            }
                            if (edgeActive) {
                                activeEdge.scrimBrush?.let { scrim ->
                                    val dx8 = (activeEdge.edgeLeftInStagePx - cx) * 0.125f
                                    val dy8 = (activeEdge.edgeTopInStagePx - cy) * 0.125f
                                    translate(wideM + dx8, wideTop + wideM + dy8) {
                                        scale(0.125f, 0.125f, pivot = Offset.Zero) {
                                            drawRect(
                                                brush = scrim,
                                                topLeft = Offset.Zero,
                                                size = Size(activeEdge.edgeWidthPx, activeEdge.edgeHeightPx),
                                                alpha = edgeAlpha,
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }

                    controlSnapshot = BackdropDirtyTracker.ControlSnapshot(
                        pyramidVersion = band.version,
                        posX = cx,
                        posY = cy,
                        widthPx = size.width,
                        heightPx = size.height,
                        shape = shape,
                        layoutDirection = layoutDirection,
                        dark = dark,
                        frost = frost,
                        density = density,
                        isSheet = isSheet,
                        surfaceIdentity = surfaceIdentity,
                        bandGeneration = bandGen,
                        bandOriginX = bandOriginX,
                        bandOriginY = bandOriginY,
                        edgeRevision = edgeRev,
                        edgeAlpha = edgeAlpha,
                    )
                    GlassPipelineMetrics.opticalLayerReRecords.incrementAndGet()
                }
            }

            // `FUSED_GLASS_AGSL` already outputs SDF-antialiased alpha (`edgeCov = clamp(0.5 - sd, 0, 1)`),
            // so `clipRect` bounds the atlas strictly to the control rect with ZERO `clipPath` StencilAttachment!
            clipRect(0f, 0f, size.width, size.height) {
                drawLayer(opt)
            }
            // Press feedback drawn strictly in foreground Canvas -> 0 opticalLayer / pyramid re-records!
            if (press > 0.001f) {
                clipPath(outlinePath) {
                    if (dark) {
                        drawRect(Color.White.copy(alpha = 0.08f * press), blendMode = BlendMode.Screen)
                    } else {
                        drawRect(Color.Black.copy(alpha = 0.05f * press))
                    }
                    drawLocalPressHighlight(dark = dark, pressGlow = press, pressPosition = pressPos)
                }
            }
        } else {
            // API 31-32 lightweight fallback: blit band-scoped 1/8 wideLayer + calibrated veil + subtle rim (0 RuntimeShader)
            val veil = if (dark) Color(0xFF141416).copy(alpha = 0.36f + 0.32f * frost) else Color.White.copy(alpha = 0.48f + 0.30f * frost)
            val relX = posInStage.x - bandOriginX
            val relY = posInStage.y - bandOriginY
            clipPath(outlinePath) {
                translate(-relX, -relY) {
                    scale(8f, 8f, pivot = Offset.Zero) {
                        drawLayer(wideLayer)
                    }
                }
                drawRect(veil)
                if (press > 0.001f) {
                    drawLocalPressHighlight(dark = dark, pressGlow = press, pressPosition = pressPos)
                }
            }
            drawFallbackHairline(outlinePath = outlinePath, c = c)
        }
    }

    private fun ContentDrawScope.drawStatic(
        c: UIKitColors,
        dark: Boolean,
        frost: Float,
        glassMode: GlassMode,
        isSheet: Boolean,
        press: Float,
        pressPos: Offset,
    ) {
        val shadow = IOSLiquidGlass.outerShadow(dark = dark, isSheet = isSheet)
        drawAnalyticalDropShadow(
            shape = shape,
            radiusPx = shadow.radius.toPx(),
            offsetYPx = shadow.offsetY.toPx(),
            color = shadow.color,
            punchOutInterior = false,
            cache = shadowCache,
            paint = shadowPaint,
        )

        val outlinePath = obtainOutlinePath(size, layoutDirection, this)
        val useAgslStatic = glassMode == GlassMode.Blur && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
        if (useAgslStatic) {
            if (!dark) {
                lightOuterContourPaint.strokeWidth = 1.15f * density
                drawIntoCanvas { canvas ->
                    canvas.nativeCanvas.drawPath(outlinePath.asAndroidPath(), lightOuterContourPaint)
                }
            }
            val radii = IOSLiquidGlass.resolveCornerRadiiPx(shape, size, layoutDirection, this)
            val baseFill = fillOverride ?: IOSLiquidGlass.staticBaseGlassColor(dark = dark, frost = frost, isSheet = isSheet)
            val shader = rimCombinedShader ?: IOSLiquidGlass.newRimCombinedShader().also {
                rimCombinedShader = it
                rimCombinedBrush = ShaderBrush(it)
            }
            IOSLiquidGlass.updateRimCombinedShader(
                shader = shader,
                size = size,
                cornerRadiiPx = radii,
                density = density,
                dark = dark,
                pressed = press,
                includeLightInnerBevel = !dark,
            )
            clipPath(outlinePath) {
                drawRect(baseFill)
                rimCombinedBrush?.let { drawRect(brush = it, blendMode = BlendMode.SrcOver) }
                drawLocalPressHighlight(dark = dark, pressGlow = press, pressPosition = pressPos)
            }
        } else {
            val baseFill = fillOverride ?: if (isSheet) c.sheetBackgroundOpaque else c.glassTintOpaque
            clipPath(outlinePath) {
                drawRect(baseFill)
                if (press > 0.001f) {
                    drawRect(if (dark) Color.White.copy(alpha = 0.08f * press) else Color.Black.copy(alpha = 0.05f * press))
                    drawLocalPressHighlight(dark = dark, pressGlow = press, pressPosition = pressPos)
                }
            }
            drawFallbackHairline(outlinePath = outlinePath, c = c)
        }
    }

    private fun ContentDrawScope.drawProminent(
        c: UIKitColors,
        dark: Boolean,
        press: Float,
        pressPos: Offset,
    ) {
        val fill = fillOverride ?: c.primaryControlBackground
        val shadow = IOSLiquidGlass.outerShadow(dark = dark, isSheet = false)
        drawAnalyticalDropShadow(
            shape = shape,
            radiusPx = shadow.radius.toPx(),
            offsetYPx = shadow.offsetY.toPx(),
            color = shadow.color,
            punchOutInterior = false,
            cache = shadowCache,
            paint = shadowPaint,
        )
        val outlinePath = obtainOutlinePath(size, layoutDirection, this)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val radii = IOSLiquidGlass.resolveCornerRadiiPx(shape, size, layoutDirection, this)
            clipPath(outlinePath) {
                drawRect(fill)
                if (dark) {
                    val hairShader = rimHairShader ?: IOSLiquidGlass.newRimHairShader().also {
                        rimHairShader = it
                        rimHairBrush = ShaderBrush(it)
                    }
                    IOSLiquidGlass.updateRimHairShader(hairShader, size, radii, density, dark = true, pressed = press, includeLightInnerBevel = false)
                    rimHairBrush?.let { drawRect(brush = it, blendMode = BlendMode.Multiply) }
                } else {
                    val specShader = rimSpecShader ?: IOSLiquidGlass.newRimSpecShader().also {
                        rimSpecShader = it
                        rimSpecBrush = ShaderBrush(it)
                    }
                    IOSLiquidGlass.updateRimSpecShader(specShader, size, radii, density, dark = false, pressed = press)
                    rimSpecBrush?.let { drawRect(brush = it, blendMode = BlendMode.Screen) }
                }
                drawLocalPressHighlight(dark = !dark, pressGlow = press, pressPosition = pressPos)
            }
        } else {
            clipPath(outlinePath) {
                drawRect(fill)
                if (press > 0.001f) {
                    drawLocalPressHighlight(dark = !dark, pressGlow = press, pressPosition = pressPos)
                }
            }
        }
    }

    private fun ContentDrawScope.drawSubtle(
        dark: Boolean,
        press: Float,
        pressPos: Offset,
    ) {
        val outlinePath = obtainOutlinePath(size, layoutDirection, this)
        val fill = fillOverride ?: if (dark) {
            Color.White.copy(alpha = 0.12f + 0.08f * press)
        } else {
            Color.Black.copy(alpha = 0.065f + 0.055f * press)
        }
        val borderBrush = Brush.verticalGradient(
            listOf(
                if (dark) Color.White.copy(alpha = 0.18f) else Color.Black.copy(alpha = 0.085f),
                if (dark) Color.White.copy(alpha = 0.06f) else Color.Black.copy(alpha = 0.045f),
            ),
        )
        clipPath(outlinePath) {
            drawRect(fill)
            drawLocalPressHighlight(dark = dark, pressGlow = press, pressPosition = pressPos)
        }
        drawPath(outlinePath, brush = borderBrush, style = Stroke(width = 0.6.dp.toPx()))
    }

    private fun DrawScope.drawFallbackHairline(outlinePath: Path, c: UIKitColors) {
        val maxCornerPx = 32.dp.toPx()
        val f = if (size.width > 0f) (minOf(size.height * 0.5f, maxCornerPx) / size.width).coerceIn(0.01f, 0.5f) else 0.18f
        val brush = Brush.horizontalGradient(
            0f to c.glassRimEnds,
            f to c.glassRimMiddle,
            (1f - f) to c.glassRimMiddle,
            1f to c.glassRimEnds,
        )
        drawPath(outlinePath, brush = brush, style = Stroke(width = 0.5.dp.toPx()))
    }
}

/**
 * Local finger-tracked highlight drawn strictly in the foreground Draw phase (0 backdrop re-sampling).
 */
internal fun DrawScope.drawLocalPressHighlight(
    dark: Boolean,
    pressGlow: Float,
    pressPosition: Offset,
) {
    val g = pressGlow.coerceIn(0f, 1f)
    if (g <= 0.002f || size.width <= 0f || size.height <= 0f) return
    val center = if (pressPosition != Offset.Unspecified &&
        pressPosition.x.isFinite() &&
        pressPosition.y.isFinite()
    ) {
        Offset(
            x = pressPosition.x.coerceIn(0f, size.width),
            y = pressPosition.y.coerceIn(0f, size.height),
        )
    } else {
        Offset(size.width * 0.5f, size.height * 0.5f)
    }
    val radius = maxOf(size.width, size.height).coerceAtLeast(1f) * 0.85f
    val peakAlpha = (if (dark) 0.17f else 0.12f) * g
    val midAlpha = peakAlpha * 0.36f
    val tint = if (dark) Color.White else Color.Black
    drawRect(
        brush = Brush.radialGradient(
            0.0f to tint.copy(alpha = peakAlpha),
            0.48f to tint.copy(alpha = midAlpha),
            1.0f to Color.Transparent,
            center = center,
            radius = radius,
        ),
        blendMode = if (dark) BlendMode.Screen else BlendMode.SrcOver,
    )
}

// ── Hardware Analytical Drop Shadow (Modifier.Node) ────────────────────────────────────────────────────────────

internal sealed interface DropShadowDrawMode {
    data class UniformRoundRect(val radiusPx: Float) : DropShadowDrawMode
    data class TopRoundedBottomFlush(val topRadiusPx: Float) : DropShadowDrawMode
    data class SplitTopBottomRoundRect(val topRadiusPx: Float, val bottomRadiusPx: Float) : DropShadowDrawMode
    data object GenericPath : DropShadowDrawMode
}

internal object DropShadowGeometry {
    fun classify(
        widthPx: Float,
        heightPx: Float,
        radiiPx: FloatArray,
        blurRadiusPx: Float,
    ): DropShadowDrawMode {
        if (radiiPx.size < 4 || widthPx <= 0f || heightPx <= 0f) return DropShadowDrawMode.GenericPath
        val tl = radiiPx[0].coerceAtLeast(0f)
        val tr = radiiPx[1].coerceAtLeast(0f)
        val br = radiiPx[2].coerceAtLeast(0f)
        val bl = radiiPx[3].coerceAtLeast(0f)
        val maxR = maxOf(tl, tr, br, bl)
        val minR = minOf(tl, tr, br, bl)
        if (maxR - minR < 0.5f) {
            return DropShadowDrawMode.UniformRoundRect(maxR)
        }
        val topSymmetric = abs(tl - tr) < 0.5f
        val bottomSymmetric = abs(bl - br) < 0.5f
        if (!topSymmetric || !bottomSymmetric) return DropShadowDrawMode.GenericPath
        val topR = (tl + tr) * 0.5f
        val botR = (bl + br) * 0.5f
        if (botR < 0.5f && topR > 0.5f) {
            return DropShadowDrawMode.TopRoundedBottomFlush(topR)
        }
        val minSplitHeight = (maxOf(topR, botR) + blurRadiusPx * 2.5f) * 2f
        if (heightPx >= minSplitHeight) {
            return DropShadowDrawMode.SplitTopBottomRoundRect(topR, botR)
        }
        return if (abs(topR - botR) <= blurRadiusPx * 0.6f) {
            DropShadowDrawMode.UniformRoundRect((topR + botR) * 0.5f)
        } else {
            DropShadowDrawMode.GenericPath
        }
    }
}

private class ShadowPathCache {
    var w: Float = -1f
    var h: Float = -1f
    var shape: Shape? = null
    var layoutDirection: LayoutDirection? = null
    var path: Path? = null
    var radiiW: Float = -1f
    var radiiH: Float = -1f
    var radiiShape: Shape? = null
    var radiiDir: LayoutDirection? = null
    var radiiDensity: Float = -1f
    var radii: FloatArray? = null
    var radiusPx: Float = -1f

    fun getOrResolveRadii(
        size: Size,
        shape: Shape,
        layoutDirection: LayoutDirection,
        density: Density,
    ): FloatArray? {
        if (abs(radiiW - size.width) < 0.25f &&
            abs(radiiH - size.height) < 0.25f &&
            radiiShape === shape &&
            radiiDir == layoutDirection &&
            abs(radiiDensity - density.density) < 0.001f
        ) {
            return radii
        }
        val resolved = if (shape == CircleShape || shape is com.kyant.shapes.RoundedRectangularShape || shape is CornerBasedShape) {
            IOSLiquidGlass.resolveCornerRadiiPx(shape, size, layoutDirection, density)
        } else {
            null
        }
        radiiW = size.width
        radiiH = size.height
        radiiShape = shape
        radiiDir = layoutDirection
        radiiDensity = density.density
        radii = resolved
        return resolved
    }

    fun getOrBuild(
        size: Size,
        shape: Shape,
        layoutDirection: LayoutDirection,
        density: Density,
    ): Path {
        val existing = path
        if (existing != null && abs(w - size.width) < 0.25f && abs(h - size.height) < 0.25f && this.shape == shape && this.layoutDirection == layoutDirection) {
            return existing
        }
        val built = Path().apply { addOutline(shape.createOutline(size, layoutDirection, density)) }
        w = size.width
        h = size.height
        this.shape = shape
        this.layoutDirection = layoutDirection
        path = built
        return built
    }
}

private fun DrawScope.drawAnalyticalDropShadow(
    shape: Shape,
    radiusPx: Float,
    offsetYPx: Float,
    color: Color,
    punchOutInterior: Boolean,
    cache: ShadowPathCache,
    paint: android.graphics.Paint,
) {
    if (color.alpha <= 0.001f || !radiusPx.isFinite() || radiusPx <= 0.5f ||
        !size.width.isFinite() || !size.height.isFinite() || size.width <= 0f || size.height <= 0f
    ) {
        return
    }
    val radii = cache.getOrResolveRadii(size, shape, layoutDirection, this)
    val drawMode = if (radii != null) {
        DropShadowGeometry.classify(size.width, size.height, radii, radiusPx)
    } else {
        DropShadowDrawMode.GenericPath
    }
    val clipOrFallbackPath = if (punchOutInterior || drawMode == DropShadowDrawMode.GenericPath) {
        cache.getOrBuild(size, shape, layoutDirection, this)
    } else {
        null
    }
    paint.color = color.toArgb()
    if (abs(cache.radiusPx - radiusPx) > 0.05f) {
        cache.radiusPx = radiusPx
        paint.maskFilter = BlurMaskFilter(radiusPx, BlurMaskFilter.Blur.NORMAL)
    }
    drawIntoCanvas { canvas ->
        val native = canvas.nativeCanvas
        native.save()
        if (punchOutInterior && clipOrFallbackPath != null) {
            canvas.clipPath(clipOrFallbackPath, ClipOp.Difference)
        }
        native.translate(0f, offsetYPx)
        val w = size.width
        val h = size.height
        when (drawMode) {
            is DropShadowDrawMode.UniformRoundRect -> {
                native.drawRoundRect(0f, 0f, w, h, drawMode.radiusPx, drawMode.radiusPx, paint)
            }
            is DropShadowDrawMode.TopRoundedBottomFlush -> {
                val pad = radiusPx * 3f + 4f
                val r = drawMode.topRadiusPx
                native.clipRect(-pad, -pad, w + pad, h)
                native.drawRoundRect(0f, 0f, w, h + r, r, r, paint)
            }
            is DropShadowDrawMode.SplitTopBottomRoundRect -> {
                val pad = radiusPx * 3f + 4f
                val midY = h * 0.5f
                native.save()
                native.clipRect(-pad, -pad, w + pad, midY)
                native.drawRoundRect(0f, 0f, w, h, drawMode.topRadiusPx, drawMode.topRadiusPx, paint)
                native.restore()
                native.save()
                native.clipRect(-pad, midY, w + pad, h + pad)
                native.drawRoundRect(0f, 0f, w, h, drawMode.bottomRadiusPx, drawMode.bottomRadiusPx, paint)
                native.restore()
            }
            DropShadowDrawMode.GenericPath -> {
                clipOrFallbackPath?.let { native.drawPath(it.asAndroidPath(), paint) }
            }
        }
        native.restore()
    }
}

/**
 * Pure `Modifier.Node` hardware analytical drop shadow (0 FBOs, 0 recomposition overhead).
 * Defaults `punchOutInterior = false` for opaque surfaces (eliminating StencilAttachment allocations).
 */
fun Modifier.iosDropShadow(
    shape: Shape,
    radius: Dp,
    offsetY: Dp,
    color: Color,
    punchOutInterior: Boolean = false,
): Modifier {
    if (color.alpha <= 0.001f || radius <= 0.dp) return this
    return this then IosDropShadowElement(
        staticShape = shape,
        shapeProvider = null,
        radius = radius,
        staticOffsetY = offsetY,
        offsetYPxProvider = null,
        color = color,
        punchOutInterior = punchOutInterior,
    )
}

internal fun Modifier.iosDropShadow(
    shapeProvider: () -> Shape,
    radius: Dp,
    offsetYPxProvider: () -> Float,
    color: Color,
    punchOutInterior: Boolean = false,
): Modifier {
    if (color.alpha <= 0.001f || radius <= 0.dp) return this
    return this then IosDropShadowElement(
        staticShape = null,
        shapeProvider = shapeProvider,
        radius = radius,
        staticOffsetY = 0.dp,
        offsetYPxProvider = offsetYPxProvider,
        color = color,
        punchOutInterior = punchOutInterior,
    )
}

private data class IosDropShadowElement(
    val staticShape: Shape?,
    val shapeProvider: (() -> Shape)?,
    val radius: Dp,
    val staticOffsetY: Dp,
    val offsetYPxProvider: (() -> Float)?,
    val color: Color,
    val punchOutInterior: Boolean,
) : ModifierNodeElement<IosDropShadowNode>() {
    override fun create(): IosDropShadowNode = IosDropShadowNode(
        staticShape, shapeProvider, radius, staticOffsetY, offsetYPxProvider, color, punchOutInterior,
    )

    override fun update(node: IosDropShadowNode) {
        node.update(staticShape, shapeProvider, radius, staticOffsetY, offsetYPxProvider, color, punchOutInterior)
    }

    override fun InspectorInfo.inspectableProperties() {
        name = "iosDropShadow"
    }
}

private class IosDropShadowNode(
    private var staticShape: Shape?,
    private var shapeProvider: (() -> Shape)?,
    private var radius: Dp,
    private var staticOffsetY: Dp,
    private var offsetYPxProvider: (() -> Float)?,
    private var color: Color,
    private var punchOutInterior: Boolean,
) : Modifier.Node(), DrawModifierNode {
    private val cache = ShadowPathCache()
    private val paint = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
        style = android.graphics.Paint.Style.FILL
    }

    fun update(
        newStaticShape: Shape?,
        newShapeProvider: (() -> Shape)?,
        newRadius: Dp,
        newStaticOffsetY: Dp,
        newOffsetYPxProvider: (() -> Float)?,
        newColor: Color,
        newPunchOut: Boolean,
    ) {
        staticShape = newStaticShape
        shapeProvider = newShapeProvider
        radius = newRadius
        staticOffsetY = newStaticOffsetY
        offsetYPxProvider = newOffsetYPxProvider
        color = newColor
        punchOutInterior = newPunchOut
        invalidateDraw()
    }

    override fun ContentDrawScope.draw() {
        val resolvedShape = shapeProvider?.invoke() ?: staticShape
        if (resolvedShape != null) {
            val offsetYPx = offsetYPxProvider?.invoke() ?: staticOffsetY.toPx()
            drawAnalyticalDropShadow(
                shape = resolvedShape,
                radiusPx = radius.toPx(),
                offsetYPx = offsetYPx,
                color = color,
                punchOutInterior = punchOutInterior,
                cache = cache,
                paint = paint,
            )
        }
        drawContent()
    }
}

// ── Zero-Recomposition Press Controller & Glass Controls ───────────────────────────────────────────────────────

/**
 * Drives the 3-channel Liquid Glass press animation (calibrated size spring, brisk glow attack /
 * ~430ms slow luminance decay, finger-tracked touch point) entirely outside composition.
 * Both `graphicsLayer { liquidScale(...) }` and `Modifier.glass(pressProgress = ..., pressPosition = ...)`
 * read values strictly in Draw/GraphicsLayer phases → **0 recompositions on press/hold/release**.
 */
@Stable
internal class GlassPressController(private val scope: CoroutineScope) {
    val scale = Animatable(0f)
    val glow = Animatable(0f)
    var position: Offset by mutableStateOf(Offset.Unspecified)

    private var immediateDown = false
    private var interactionDown = false
    private var activePressed = false
    private var scaleJob: Job? = null
    private var glowJob: Job? = null

    fun setImmediateDown(down: Boolean, enabled: Boolean) {
        immediateDown = down && enabled
        sync(enabled)
    }

    fun setInteractionDown(down: Boolean, enabled: Boolean) {
        interactionDown = down && enabled
        sync(enabled)
    }

    fun updatePosition(pos: Offset) {
        position = pos
    }

    fun syncEnabled(enabled: Boolean) {
        if (!enabled && (immediateDown || interactionDown || activePressed)) {
            immediateDown = false
            interactionDown = false
            sync(false)
        }
    }

    private fun sync(enabled: Boolean) {
        val next = enabled && (immediateDown || interactionDown)
        if (next == activePressed) return
        activePressed = next
        scaleJob?.cancel()
        glowJob?.cancel()
        val target = if (next) 1f else 0f
        scaleJob = scope.launch {
            scale.animateTo(target, UIKitMotion.liquidPress)
        }
        glowJob = scope.launch {
            glow.animateTo(
                target,
                if (next) UIKitMotion.liquidPressGlowAttack else UIKitMotion.liquidPressGlowRelease,
            )
        }
    }
}

@Composable
internal fun rememberGlassPressController(
    interaction: MutableInteractionSource,
    enabled: Boolean,
): GlassPressController {
    val scope = rememberCoroutineScope()
    val controller = remember(scope) { GlassPressController(scope) }
    LaunchedEffect(enabled) {
        controller.syncEnabled(enabled)
    }
    LaunchedEffect(interaction, enabled) {
        val activePresses = mutableListOf<PressInteraction.Press>()
        interaction.interactions.collect { ev ->
            when (ev) {
                is PressInteraction.Press -> activePresses.add(ev)
                is PressInteraction.Release -> activePresses.remove(ev.press)
                is PressInteraction.Cancel -> activePresses.remove(ev.press)
            }
            controller.setInteractionDown(activePresses.isNotEmpty(), enabled)
        }
    }
    return controller
}

/** Visual hierarchy for [GlassButton] and [GlassIconButton] (excludes internal sheet/dialog materials). */
enum class GlassButtonStyle {
    /** Frosted Liquid Glass surface (default secondary / toolbar action). */
    Regular,

    /** High-contrast solid monochrome CTA (0 FBOs, 0 Stencil). */
    Prominent,

    /** Lightweight translucent button nested inside a glass card (0 FBOs). */
    Subtle,
}

/** Semantic intent for [GlassButton] and [GlassIconButton]. */
enum class GlassButtonRole {
    Normal,
    Destructive,
}

@DslMarker
annotation class UIKitToolbarDsl

/**
 * Layer-2 iOS 26 capsule button (`controlSize(.large)`): orthogonal [style] and [role] make
 * contradictory configurations impossible, [loading] automatically blocks duplicate submits, and
 * disabled state preserves accessible button semantics.
 */
@Composable
fun GlassButton(
    title: String,
    modifier: Modifier = Modifier,
    symbol: String? = null,
    style: GlassButtonStyle = GlassButtonStyle.Regular,
    role: GlassButtonRole = GlassButtonRole.Normal,
    loading: Boolean = false,
    enabled: Boolean = true,
    font: UIKitFont = UIKitFonts.body,
    height: Dp = UIKitMetrics.glassButtonHeight,
    onClick: () -> Unit,
) {
    val interactive = enabled && !loading && !LocalModalInputBlocked.current
    val interaction = remember { MutableInteractionSource() }
    val press = rememberGlassPressController(interaction = interaction, enabled = interactive)
    val c = UIKit.colors
    val isProminent = style == GlassButtonStyle.Prominent
    val isDestructive = role == GlassButtonRole.Destructive
    val content = when {
        isProminent && isDestructive -> Color.White
        isProminent -> c.primaryControlForeground
        isDestructive -> c.red
        else -> c.label
    }
    val fillOverride = if (isProminent && isDestructive) c.red else null
    val surfaceStyle = when (style) {
        GlassButtonStyle.Regular -> GlassStyle.Regular
        GlassButtonStyle.Prominent -> GlassStyle.Prominent
        GlassButtonStyle.Subtle -> GlassStyle.Subtle
    }

    Box(
        modifier
            .height(height)
            .semantics(mergeDescendants = true) {
                this.role = Role.Button
                if (!enabled || loading) disabled()
            }
            .observeImmediatePress(
                enabled = interactive,
                onPositionChange = { press.updatePosition(it) },
            ) { press.setImmediateDown(it, interactive) }
            .graphicsLayer { liquidScale(press.scale.value) }
            .clickable(
                interactionSource = interaction,
                indication = null,
                enabled = interactive,
                role = Role.Button,
                onClickLabel = title,
                onClick = onClick,
            )
            .glass(
                shape = ContinuousCapsule,
                style = surfaceStyle,
                pressProgress = { press.glow.value },
                pressPosition = { press.position },
                fillOverride = fillOverride,
            )
            .padding(horizontal = UIKitMetrics.glassButtonHorizontalPadding),
        contentAlignment = Alignment.Center,
    ) {
        val effectiveContent = content.copy(alpha = if (enabled) 1f else 0.4f)
        CompositionLocalProvider(LocalContentColor provides effectiveContent) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(UIKitMetrics.glassButtonIconGap),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (loading) {
                    UIKitSpinner(size = 16.dp, color = effectiveContent)
                } else {
                    symbol?.let { UIKitSymbol(it, size = if (height < 40.dp) 15.dp else 19.dp) }
                }
                UIKitText(title, font = font, maxLines = 1)
            }
        }
    }
}

/**
 * Layer-2 circular icon button (`44dp` Liquid Glass circle, 0-recomposition press).
 * Requires a non-blank accessibility [label] written into TalkBack semantics (including when disabled).
 */
@Composable
fun GlassIconButton(
    symbol: String,
    label: String,
    modifier: Modifier = Modifier,
    size: Dp = UIKitMetrics.toolbarButtonDiameter,
    iconSize: Dp = UIKitMetrics.toolbarIcon,
    style: GlassButtonStyle = GlassButtonStyle.Regular,
    role: GlassButtonRole = GlassButtonRole.Normal,
    enabled: Boolean = true,
    loading: Boolean = false,
    onClick: () -> Unit,
) {
    require(label.isNotBlank()) { "GlassIconButton requires a non-blank accessibility label." }
    val interactive = enabled && !loading && !LocalModalInputBlocked.current
    val interaction = remember { MutableInteractionSource() }
    val press = rememberGlassPressController(interaction = interaction, enabled = interactive)
    val c = UIKit.colors
    val isProminent = style == GlassButtonStyle.Prominent
    val isDestructive = role == GlassButtonRole.Destructive
    val contentColor = when {
        isProminent && isDestructive -> Color.White
        isProminent -> c.primaryControlForeground
        isDestructive -> c.red
        else -> LocalContentColor.current
    }
    val fillOverride = if (isProminent && isDestructive) c.red else null
    val surfaceStyle = when (style) {
        GlassButtonStyle.Regular -> GlassStyle.Regular
        GlassButtonStyle.Prominent -> GlassStyle.Prominent
        GlassButtonStyle.Subtle -> GlassStyle.Subtle
    }
    Box(
        modifier
            .size(size)
            .semantics(mergeDescendants = true) {
                contentDescription = label
                this.role = Role.Button
                if (!enabled || loading) disabled()
            }
            .observeImmediatePress(
                enabled = interactive,
                onPositionChange = { press.updatePosition(it) },
            ) { press.setImmediateDown(it, interactive) }
            .graphicsLayer {
                alpha = if (enabled) 1f else 0.42f
                liquidScale(press.scale.value)
            }
            .clickable(
                interactionSource = interaction,
                indication = null,
                enabled = interactive,
                role = Role.Button,
                onClickLabel = label,
                onClick = onClick,
            )
            .glass(
                shape = CircleShape,
                style = surfaceStyle,
                pressProgress = { press.glow.value },
                pressPosition = { press.position },
                fillOverride = fillOverride,
            ),
        contentAlignment = Alignment.Center,
    ) {
        if (loading) {
            UIKitSpinner(size = (iconSize * 0.78f).coerceAtLeast(14.dp), color = contentColor)
        } else {
            UIKitSymbol(symbol, size = iconSize, tint = contentColor)
        }
    }
}

/**
 * DSL receiver for [GlassToolbarGroup] encapsulating the shared `MutableInteractionSource` so
 * sibling toolbar buttons share one glass capsule, press spring, and highlight while keeping
 * independent click targets, focus, and accessibility labels.
 */
@UIKitToolbarDsl
@Stable
class GlassToolbarScope internal constructor(
    private val sharedInteraction: MutableInteractionSource,
) {
    @Composable
    fun Action(
        symbol: String,
        label: String,
        modifier: Modifier = Modifier,
        iconSize: Dp = 19.dp,
        enabled: Boolean = true,
        onClick: () -> Unit,
    ) {
        require(label.isNotBlank()) { "GlassToolbarScope.Action requires a non-blank accessibility label." }
        val baseTint = LocalContentColor.current
        val tint = if (enabled) baseTint else baseTint.copy(alpha = 0.35f)
        Box(
            modifier
                .size(width = UIKitMetrics.toolbarButtonDiameter, height = UIKitMetrics.toolbarButtonDiameter)
                .semantics(mergeDescendants = true) {
                    contentDescription = label
                    role = Role.Button
                    if (!enabled) disabled()
                }
                .let { base ->
                    if (enabled) {
                        base.pressable(Press.None, label = label, interaction = sharedInteraction, onClick = onClick)
                    } else {
                        base
                    }
                },
            contentAlignment = Alignment.Center,
        ) {
            UIKitSymbol(symbol, size = iconSize, tint = tint)
        }
    }
}

/** One shared glass surface and 0-recomposition press spring for adjacent toolbar actions (iOS `ToolbarItemGroup`). */
@Composable
fun GlassToolbarGroup(
    modifier: Modifier = Modifier,
    content: @Composable GlassToolbarScope.() -> Unit,
) {
    val interaction = remember { MutableInteractionSource() }
    val press = rememberGlassPressController(interaction = interaction, enabled = true)
    val toolbarScope = remember(interaction) { GlassToolbarScope(interaction) }
    Row(
        modifier
            .height(UIKitMetrics.toolbarButtonDiameter)
            .observeImmediatePress(
                enabled = true,
                onPositionChange = { press.updatePosition(it) },
            ) { press.setImmediateDown(it, true) }
            .graphicsLayer { liquidScale(press.scale.value) }
            .glass(
                shape = ContinuousCapsule,
                style = GlassStyle.Regular,
                pressProgress = { press.glow.value },
                pressPosition = { press.position },
            ),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        toolbarScope.content()
    }
}

/** A glass capsule label (到底部, toasts). */
@Composable
fun GlassCapsule(
    modifier: Modifier = Modifier,
    minHeight: Dp,
    horizontal: Dp,
    vertical: Dp = 0.dp,
    style: GlassStyle = GlassStyle.Regular,
    content: @Composable () -> Unit,
) {
    Box(
        modifier
            .defaultMinSize(minHeight = minHeight)
            .glass(ContinuousCapsule, style = style)
            .padding(horizontal = horizontal, vertical = vertical),
        contentAlignment = Alignment.Center,
    ) {
        content()
    }
}
