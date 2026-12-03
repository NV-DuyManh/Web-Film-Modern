import { resolveMovieImages } from './movieImages.js';
import { routeSegment } from './nameRoutes.js';

export async function createManualEpisode(values, { addDocument, movie, users, send, onFailure = () => {
    console.warn('Manual episode email failed');
} }) {
    // The admin form owns delivery for this creation. The catalog worker only
    // consumes episodes explicitly marked by an automated write path.
    const episode = await addDocument('Episodes', values);
    const notified = new Set();
    for (const user of users || []) {
        if (!Array.isArray(user?.listFavorite) || user.favoriteEpisodeMail === false
            || !user.listFavorite.some(id => String(id) === String(values.movieID))) continue;
        const email = typeof user.email === 'string' ? user.email.trim() : '';
        if (!email || notified.has(email.toLowerCase())) continue;
        notified.add(email.toLowerCase());
        Promise.resolve().then(() => send({
            to_email: email,
            user_name: user.name || email,
            movie_name: movie?.otherName || movie?.name || 'Phim Mới',
            episode_number: values.numberEpisode,
            release_date: new Date().toLocaleDateString('vi-VN'),
            movie_banner: resolveMovieImages(movie || {}).bannerUrl,
            watch_url: `https://mfilm.online/phim/${routeSegment(movie)}`,
        })).catch(onFailure);
    }
    return episode;
}
